-- CreateIndex
CREATE INDEX "invite_redeemed_by_idx" ON "invite"("redeemed_by_id");

-- CreateIndex
CREATE INDEX "chapter_read_chapter_idx" ON "chapter_read"("chapter_id");

-- CreateIndex
CREATE INDEX "job_requested_by_idx" ON "job"("requested_by_id");
