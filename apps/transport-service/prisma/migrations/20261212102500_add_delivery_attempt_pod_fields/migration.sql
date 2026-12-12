-- AlterTable: add optional Proof-of-Delivery (POD) Cloudinary asset metadata on delivery_attempts
ALTER TABLE "transport"."delivery_attempts"
  ADD COLUMN IF NOT EXISTS "pod_public_id" VARCHAR(255),
  ADD COLUMN IF NOT EXISTS "pod_asset_version" VARCHAR(40),
  ADD COLUMN IF NOT EXISTS "pod_format" VARCHAR(20),
  ADD COLUMN IF NOT EXISTS "pod_bytes" INTEGER,
  ADD COLUMN IF NOT EXISTS "pod_width" INTEGER,
  ADD COLUMN IF NOT EXISTS "pod_height" INTEGER,
  ADD COLUMN IF NOT EXISTS "pod_captured_at" TIMESTAMPTZ(6);
