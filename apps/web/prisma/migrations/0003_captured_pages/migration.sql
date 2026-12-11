-- Capture mode (docs/CAPTURE-MODE.md): pages forwarded by the Browser Bridge
-- extension for plugins that declare a `capture` block.

-- AlterTable
ALTER TABLE "plugin" ADD COLUMN "capture_config" JSONB;

-- CreateTable
CREATE TABLE "captured_page" (
    "id" TEXT NOT NULL,
    "plugin_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "html_enc" BYTEA NOT NULL,
    "sha256" TEXT NOT NULL,
    "bytes" INTEGER NOT NULL,
    "captured_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "captured_page_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "captured_page_plugin_url_key" ON "captured_page"("plugin_id", "url");

-- CreateIndex
CREATE INDEX "captured_page_retention_idx" ON "captured_page"("kind", "updated_at");

-- AddForeignKey
ALTER TABLE "captured_page" ADD CONSTRAINT "captured_page_plugin_id_fkey" FOREIGN KEY ("plugin_id") REFERENCES "plugin"("id") ON DELETE CASCADE ON UPDATE CASCADE;
