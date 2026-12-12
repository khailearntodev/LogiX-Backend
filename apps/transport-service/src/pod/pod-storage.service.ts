import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BusinessRuleViolationError } from '@logix/errors';

export const ALLOWED_POD_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedPodMimeType = (typeof ALLOWED_POD_MIME_TYPES)[number];

export const ALLOWED_POD_FORMATS = ['jpg', 'jpeg', 'png', 'webp'] as const;

const POD_TRANSFORMATION = 'c_limit,h_1600,q_auto:good,w_1600';
const SAFE_SEGMENT = /[^a-zA-Z0-9_-]/g;

export interface PodUploadSignatureInput {
  tenantId: string;
  tripId: string;
  tripNumber: string;
  stopId: string;
  shipmentId: string;
  shipmentNumber?: string | null;
  driverId: string;
  action: 'DELIVER' | 'FAIL';
  attemptNumber: number;
  requestId: string;
  mimeType: AllowedPodMimeType;
  fileSizeBytes: number;
  now?: Date;
}

export interface PodUploadSignatureResult {
  uploadUrl: string;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  assetFolder: string;
  publicId: string;
  type: 'authenticated';
  overwrite: 'true';
  transformation: string;
  tags: string;
  context: string;
  maxBytes: number;
  allowedMimeTypes: readonly string[];
}

export type PodAssetView = {
  publicId: string;
  url: string;
  format: string;
  bytes: number | null;
  width: number | null;
  height: number | null;
  capturedAt: string | null;
};

function sanitizeSegment(raw: string): string {
  return raw.replace(SAFE_SEGMENT, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function formatYearMonth(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

@Injectable()
export class PodStorageService {
  private readonly cloudName: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly baseFolder: string;
  private readonly maxBytes: number;

  constructor(config: ConfigService) {
    this.cloudName = config.getOrThrow<string>('CLOUDINARY_CLOUD_NAME');
    this.apiKey = config.getOrThrow<string>('CLOUDINARY_API_KEY');
    this.apiSecret = config.getOrThrow<string>('CLOUDINARY_API_SECRET');
    this.baseFolder = config.getOrThrow<string>('CLOUDINARY_BASE_FOLDER');
    this.maxBytes = config.getOrThrow<number>('CLOUDINARY_POD_MAX_BYTES');
  }

  buildFolder(params: {
    tenantId: string;
    tripNumber: string;
    stopId: string;
    now?: Date;
  }): string {
    const yearMonth = formatYearMonth(params.now ?? new Date());
    const safeTrip = sanitizeSegment(params.tripNumber) || 'trip';
    return `${this.baseFolder}/pod/${params.tenantId}/${yearMonth}/${safeTrip}/${params.stopId}`;
  }

  buildPublicId(params: {
    folder: string;
    action: 'DELIVER' | 'FAIL';
    attemptNumber: number;
    requestId: string;
  }): string {
    const outcome = params.action === 'DELIVER' ? 'delivered' : 'failed';
    const shortReq = params.requestId.replace(/-/g, '').slice(0, 8).toLowerCase();
    return `${params.folder}/${outcome}_${params.attemptNumber}_${shortReq}`;
  }

  createSignedUploadParams(
    input: PodUploadSignatureInput,
  ): PodUploadSignatureResult {
    if (
      !ALLOWED_POD_MIME_TYPES.includes(input.mimeType)
    ) {
      throw new BusinessRuleViolationError('POD_UNSUPPORTED_MEDIA_TYPE');
    }
    if (input.fileSizeBytes <= 0 || input.fileSizeBytes > this.maxBytes) {
      throw new BusinessRuleViolationError('POD_FILE_TOO_LARGE');
    }

    const now = input.now ?? new Date();
    const timestamp = Math.floor(now.getTime() / 1000);
    const assetFolder = this.buildFolder({
      tenantId: input.tenantId,
      tripNumber: input.tripNumber,
      stopId: input.stopId,
      now,
    });
    const publicId = this.buildPublicId({
      folder: assetFolder,
      action: input.action,
      attemptNumber: input.attemptNumber,
      requestId: input.requestId,
    });

    const outcomeTag = input.action === 'DELIVER' ? 'DELIVERED' : 'FAILED';
    const tagList = [
      'pod',
      `tenant:${input.tenantId}`,
      `trip:${sanitizeSegment(input.tripNumber)}`,
      `outcome:${outcomeTag}`,
    ];
    if (input.shipmentNumber) {
      tagList.push(`shipment:${sanitizeSegment(input.shipmentNumber)}`);
    }
    const tags = tagList.join(',');

    const contextPairs = [
      `driver_id=${input.driverId}`,
      `shipment_id=${input.shipmentId}`,
      `stop_id=${input.stopId}`,
      `tenant_id=${input.tenantId}`,
      `trip_id=${input.tripId}`,
      `trip_number=${sanitizeSegment(input.tripNumber)}`,
    ];
    const context = contextPairs.join('|');

    const signedFields: Record<string, string> = {
      asset_folder: assetFolder,
      context,
      overwrite: 'true',
      public_id: publicId,
      tags,
      timestamp: String(timestamp),
      transformation: POD_TRANSFORMATION,
      type: 'authenticated',
    };

    const signaturePayload = Object.keys(signedFields)
      .sort()
      .map((key) => `${key}=${signedFields[key]}`)
      .join('&');

    const signature = createHash('sha1')
      .update(`${signaturePayload}${this.apiSecret}`)
      .digest('hex');

    return {
      uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(this.cloudName)}/image/upload`,
      cloudName: this.cloudName,
      apiKey: this.apiKey,
      timestamp,
      signature,
      assetFolder,
      publicId,
      type: 'authenticated',
      overwrite: 'true',
      transformation: POD_TRANSFORMATION,
      tags,
      context,
      maxBytes: this.maxBytes,
      allowedMimeTypes: ALLOWED_POD_MIME_TYPES,
    };
  }

  /**
   * Enforces strict tenant/trip/stop ownership on any submitted Cloudinary public_id
   * so a client cannot attach another tenant's or trip's asset.
   */
  assertValidPodPublicId(params: {
    publicId: string;
    tenantId: string;
    tripNumber: string;
    stopId: string;
  }): void {
    const { publicId, tenantId, tripNumber, stopId } = params;
    if (
      !publicId ||
      publicId.includes('..') ||
      publicId.startsWith('/') ||
      publicId.endsWith('/') ||
      /\s/.test(publicId)
    ) {
      throw new BusinessRuleViolationError('POD_INVALID_PUBLIC_ID');
    }

    const safeTrip = sanitizeSegment(tripNumber) || 'trip';
    const pattern = new RegExp(
      `^${escapeRegExp(this.baseFolder)}/pod/${escapeRegExp(tenantId)}/\\d{4}-\\d{2}/${escapeRegExp(safeTrip)}/${escapeRegExp(stopId)}/(delivered|failed)_\\d+_[0-9a-f]{8}$`,
    );

    if (!pattern.test(publicId)) {
      throw new BusinessRuleViolationError('POD_PUBLIC_ID_TENANT_MISMATCH');
    }
  }

  /**
   * Generates a Cloudinary signed authenticated delivery URL (`s--<8chars>--`)
   * compatible with Cloudinary Free & Enterprise accounts.
   */
  createSignedDeliveryUrl(params: {
    publicId: string;
    format?: string | null;
    version?: string | null;
  }): string {
    const ext = (params.format ?? 'jpg').toLowerCase().replace(/[^a-z0-9]/g, '') || 'jpg';
    const assetPath = `${params.publicId}.${ext}`;
    const signature = createHash('sha1')
      .update(`${assetPath}${this.apiSecret}`)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .slice(0, 8);

    const versionSegment = params.version
      ? `v${String(params.version).replace(/^v/i, '')}/`
      : '';

    return `https://res.cloudinary.com/${encodeURIComponent(this.cloudName)}/image/authenticated/s--${signature}--/${versionSegment}${assetPath}`;
  }

  toAssetView(attempt: {
    podPublicId: string | null;
    podAssetVersion: string | null;
    podFormat: string | null;
    podBytes: number | null;
    podWidth: number | null;
    podHeight: number | null;
    podCapturedAt: Date | null;
  }): PodAssetView | null {
    if (!attempt.podPublicId) return null;
    const format = attempt.podFormat ?? 'jpg';
    return {
      publicId: attempt.podPublicId,
      url: this.createSignedDeliveryUrl({
        publicId: attempt.podPublicId,
        format,
        version: attempt.podAssetVersion,
      }),
      format,
      bytes: attempt.podBytes,
      width: attempt.podWidth,
      height: attempt.podHeight,
      capturedAt: attempt.podCapturedAt ? attempt.podCapturedAt.toISOString() : null,
    };
  }
}
