-- Bulk catalogue upload: batch + queue items (additive only, no existing table touched).
CREATE TYPE "BulkItemStatus" AS ENUM ('QUEUED', 'PROCESSING', 'DONE', 'FAILED');

CREATE TABLE "bulk_upload_batches" (
    "id" TEXT NOT NULL,
    "manufacturer_id" TEXT NOT NULL,
    "file_name" TEXT,
    "total_items" INTEGER NOT NULL,
    "skip_ai" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bulk_upload_batches_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "bulk_upload_items" (
    "id" TEXT NOT NULL,
    "batch_id" TEXT NOT NULL,
    "row_number" INTEGER NOT NULL,
    "sku" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    "raw_image_key" TEXT NOT NULL,
    "raw_image_url" TEXT NOT NULL,
    "status" "BulkItemStatus" NOT NULL DEFAULT 'QUEUED',
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_at" TIMESTAMP(3),
    "product_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "bulk_upload_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "bulk_upload_batches_manufacturer_id_created_at_idx" ON "bulk_upload_batches"("manufacturer_id", "created_at");
CREATE INDEX "bulk_upload_items_batch_id_status_idx" ON "bulk_upload_items"("batch_id", "status");
CREATE INDEX "bulk_upload_items_status_created_at_idx" ON "bulk_upload_items"("status", "created_at");
CREATE UNIQUE INDEX "bulk_upload_items_batch_id_sku_key" ON "bulk_upload_items"("batch_id", "sku");

ALTER TABLE "bulk_upload_batches" ADD CONSTRAINT "bulk_upload_batches_manufacturer_id_fkey" FOREIGN KEY ("manufacturer_id") REFERENCES "manufacturers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "bulk_upload_items" ADD CONSTRAINT "bulk_upload_items_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "bulk_upload_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
