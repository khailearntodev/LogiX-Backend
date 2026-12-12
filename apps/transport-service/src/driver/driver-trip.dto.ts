import { z } from 'zod';
import {
  TRANSPORT_MAX_PAGE_NUMBER,
  TRANSPORT_MAX_REASON_LENGTH,
} from '@logix/messaging';
import {
  ALLOWED_POD_FORMATS,
  ALLOWED_POD_MIME_TYPES,
} from '../pod/pod-storage.service.js';

const uuid = z.string().uuid();
const version = z.number().int().positive().safe();

export const podUploadSignatureSchema = z
  .object({
    action: z.enum(['DELIVER', 'FAIL']),
    requestId: uuid,
    expectedTripVersion: version,
    expectedStopVersion: version,
    mimeType: z.enum(ALLOWED_POD_MIME_TYPES),
    fileSizeBytes: z.number().int().positive(),
  })
  .strict();

export const podPhotoInputSchema = z
  .object({
    publicId: z.string().trim().min(1).max(255),
    version: z
      .union([z.string().trim().min(1).max(40), z.number().int().positive()])
      .transform((value) => String(value))
      .optional(),
    format: z.enum(ALLOWED_POD_FORMATS).default('jpg'),
    bytes: z.number().int().positive().max(20_971_520),
    width: z.number().int().positive().max(10_000).optional(),
    height: z.number().int().positive().max(10_000).optional(),
    capturedAt: z.string().datetime().optional(),
  })
  .strict();

export const driverTripListSchema = z
  .object({
    scope: z.enum(['current', 'history']).default('current'),
    driverId: uuid.optional(),
    page: z.coerce
      .number()
      .int()
      .positive()
      .max(TRANSPORT_MAX_PAGE_NUMBER)
      .default(1),
    pageSize: z.coerce.number().int().positive().max(100).default(20),
  })
  .strict();

export const driverActionPreviewSchema = z
  .object({
    action: z.enum(['DELIVER', 'FAIL']),
    expectedTripVersion: version,
    expectedStopVersion: version,
    actingReason: z
      .string()
      .trim()
      .min(1)
      .max(TRANSPORT_MAX_REASON_LENGTH),
    reason: z.string().trim().min(1).max(TRANSPORT_MAX_REASON_LENGTH).optional(),
  })
  .strict()
  .refine((value) => value.action === 'FAIL' || value.reason === undefined)
  .refine((value) => value.action !== 'FAIL' || value.reason !== undefined);

export const driverActionCommandSchema = z
  .object({
    requestId: uuid,
    expectedTripVersion: version,
    expectedStopVersion: version,
    confirmed: z.literal(true),
    previewToken: z.string().min(1).max(4096).optional(),
    actingReason: z
      .string()
      .trim()
      .min(1)
      .max(TRANSPORT_MAX_REASON_LENGTH)
      .optional(),
    reason: z.string().trim().min(1).max(TRANSPORT_MAX_REASON_LENGTH).optional(),
    podPhoto: podPhotoInputSchema.optional(),
  })
  .strict();

export type DriverTripListQuery = z.infer<typeof driverTripListSchema>;
export type DriverActionPreviewDto = z.infer<typeof driverActionPreviewSchema>;
export type DriverActionCommandDto = z.infer<typeof driverActionCommandSchema>;
export type PodUploadSignatureDto = z.infer<typeof podUploadSignatureSchema>;
export type PodPhotoInputDto = z.infer<typeof podPhotoInputSchema>;
