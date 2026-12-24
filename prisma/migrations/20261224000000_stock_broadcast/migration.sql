-- CreateEnum
CREATE TYPE "BroadcastRecipientStatus" AS ENUM ('PENDING', 'SENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "stock_broadcasts" (
    "id" TEXT NOT NULL,
    "manufacturer_id" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "image_urls" TEXT[],
    "design_numbers" TEXT[],
    "audience_label" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_broadcasts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_broadcast_recipients" (
    "id" TEXT NOT NULL,
    "broadcast_id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "store_name" TEXT NOT NULL,
    "phone" TEXT,
    "status" "BroadcastRecipientStatus" NOT NULL DEFAULT 'PENDING',
    "error" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "wa_message_id" TEXT,
    "sent_at" TIMESTAMP(3),
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_broadcast_recipients_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stock_broadcasts_manufacturer_id_created_at_idx" ON "stock_broadcasts"("manufacturer_id", "created_at");

-- CreateIndex
CREATE INDEX "stock_broadcast_recipients_broadcast_id_status_idx" ON "stock_broadcast_recipients"("broadcast_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "stock_broadcast_recipients_broadcast_id_store_id_key" ON "stock_broadcast_recipients"("broadcast_id", "store_id");

-- AddForeignKey
ALTER TABLE "stock_broadcasts" ADD CONSTRAINT "stock_broadcasts_manufacturer_id_fkey" FOREIGN KEY ("manufacturer_id") REFERENCES "manufacturers"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_broadcast_recipients" ADD CONSTRAINT "stock_broadcast_recipients_broadcast_id_fkey" FOREIGN KEY ("broadcast_id") REFERENCES "stock_broadcasts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_broadcast_recipients" ADD CONSTRAINT "stock_broadcast_recipients_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;

