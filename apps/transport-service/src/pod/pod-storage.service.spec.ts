import { ConfigService } from '@nestjs/config';
import { BusinessRuleViolationError } from '@logix/errors';
import { PodStorageService } from './pod-storage.service.js';

describe('PodStorageService', () => {
  const tenantA = '11111111-1111-4111-8111-111111111111';
  const tenantB = '22222222-2222-4222-8222-222222222222';
  const tripId = '33333333-3333-4333-8333-333333333333';
  const stopId = '44444444-4444-4444-8444-444444444444';
  const shipmentId = '55555555-5555-4555-8555-555555555555';
  const driverId = '66666666-6666-4666-8666-666666666666';
  const requestId = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

  const makeService = () => {
    const values: Record<string, string | number> = {
      CLOUDINARY_CLOUD_NAME: 'dlbzgaj4n',
      CLOUDINARY_API_KEY: '525925211153871',
      CLOUDINARY_API_SECRET: 'test-secret-key',
      CLOUDINARY_BASE_FOLDER: 'logix-image',
      CLOUDINARY_POD_MAX_BYTES: 5242880,
    };
    const config = {
      getOrThrow: (key: string) => {
        if (!(key in values)) throw new Error(`Missing ${key}`);
        return values[key];
      },
    } as unknown as ConfigService;
    return new PodStorageService(config);
  };

  it('builds tenant-scoped dynamic folder, deterministic publicId, and valid SHA-1 upload signature', () => {
    const service = makeService();
    const res = service.createSignedUploadParams({
      tenantId: tenantA,
      tripId,
      tripNumber: 'TRP-DEMO-0005',
      stopId,
      shipmentId,
      shipmentNumber: 'SHP-001',
      driverId,
      action: 'DELIVER',
      attemptNumber: 1,
      requestId,
      mimeType: 'image/jpeg',
      fileSizeBytes: 512000,
      now: new Date('2026-12-12T03:00:00Z'),
    });

    expect(res.uploadUrl).toBe(
      'https://api.cloudinary.com/v1_1/dlbzgaj4n/image/upload',
    );
    expect(res.assetFolder).toBe(
      `logix-image/pod/${tenantA}/2026-12/TRP-DEMO-0005/${stopId}`,
    );
    expect(res.publicId).toBe(
      `logix-image/pod/${tenantA}/2026-12/TRP-DEMO-0005/${stopId}/delivered_1_a1b2c3d4`,
    );
    expect(res.type).toBe('authenticated');
    expect(res.signature).toMatch(/^[0-9a-f]{40}$/);
    expect(res.tags).toContain(`tenant:${tenantA}`);
    expect(res.tags).toContain('trip:TRP-DEMO-0005');
    expect(res.tags).toContain('shipment:SHP-001');
  });

  it('rejects oversized files and unsupported media types', () => {
    const service = makeService();
    expect(() =>
      service.createSignedUploadParams({
        tenantId: tenantA,
        tripId,
        tripNumber: 'TRP-DEMO-0005',
        stopId,
        shipmentId,
        driverId,
        action: 'DELIVER',
        attemptNumber: 1,
        requestId,
        mimeType: 'image/jpeg',
        fileSizeBytes: 6 * 1024 * 1024,
      }),
    ).toThrow(BusinessRuleViolationError);

    expect(() =>
      service.createSignedUploadParams({
        tenantId: tenantA,
        tripId,
        tripNumber: 'TRP-DEMO-0005',
        stopId,
        shipmentId,
        driverId,
        action: 'FAIL',
        attemptNumber: 1,
        requestId,
        mimeType: 'application/pdf' as 'image/jpeg',
        fileSizeBytes: 1000,
      }),
    ).toThrow(BusinessRuleViolationError);
  });

  it('enforces strict tenant, trip, and stop prefix validation on submitted publicId', () => {
    const service = makeService();
    const validId = `logix-image/pod/${tenantA}/2026-12/TRP-DEMO-0005/${stopId}/delivered_1_a1b2c3d4`;

    expect(() =>
      service.assertValidPodPublicId({
        publicId: validId,
        tenantId: tenantA,
        tripNumber: 'TRP-DEMO-0005',
        stopId,
      }),
    ).not.toThrow();

    // Cross-tenant attempt MUST fail closed
    expect(() =>
      service.assertValidPodPublicId({
        publicId: validId,
        tenantId: tenantB,
        tripNumber: 'TRP-DEMO-0005',
        stopId,
      }),
    ).toThrow(BusinessRuleViolationError);

    // Path traversal attempt MUST fail closed
    expect(() =>
      service.assertValidPodPublicId({
        publicId: `logix-image/pod/${tenantA}/../${tenantB}/2026-12/TRP-DEMO-0005/${stopId}/delivered_1_a1b2c3d4`,
        tenantId: tenantA,
        tripNumber: 'TRP-DEMO-0005',
        stopId,
      }),
    ).toThrow(BusinessRuleViolationError);
  });

  it('generates signed authenticated delivery URLs', () => {
    const service = makeService();
    const url = service.createSignedDeliveryUrl({
      publicId: `logix-image/pod/${tenantA}/2026-12/TRP-DEMO-0005/${stopId}/delivered_1_a1b2c3d4`,
      format: 'jpg',
      version: '1734000000',
    });

    expect(url).toMatch(
      /^https:\/\/res\.cloudinary\.com\/dlbzgaj4n\/image\/authenticated\/s--[A-Za-z0-9_-]{8}--\/v1734000000\/logix-image\/pod\//,
    );
  });
});
