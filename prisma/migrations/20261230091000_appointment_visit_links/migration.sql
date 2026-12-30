-- AlterTable
ALTER TABLE "Appointment" ADD COLUMN "queueInvoiceId" TEXT,
ADD COLUMN "queuedAt" TIMESTAMP(3),
ADD COLUMN "visitEncounterId" TEXT;

-- CreateIndex
CREATE INDEX "Appointment_date_idx" ON "Appointment"("date");

-- CreateIndex
CREATE INDEX "Appointment_staffId_idx" ON "Appointment"("staffId");

-- CreateIndex
CREATE INDEX "Appointment_queueInvoiceId_idx" ON "Appointment"("queueInvoiceId");

-- CreateIndex
CREATE INDEX "Appointment_visitEncounterId_idx" ON "Appointment"("visitEncounterId");

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_queueInvoiceId_fkey" FOREIGN KEY ("queueInvoiceId") REFERENCES "Invoice"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Appointment" ADD CONSTRAINT "Appointment_visitEncounterId_fkey" FOREIGN KEY ("visitEncounterId") REFERENCES "Encounter"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Assign existing follow-up appointments to the doctor of the booking encounter.
UPDATE "Appointment" AS a
SET "staffId" = e."doctorId"
FROM "Encounter" AS e
JOIN "Staff" AS s ON s."id" = e."doctorId"
WHERE e."appointmentId" = a."id"
  AND a."staffId" IS NULL
  AND s."accountType" = 'PHYSICIAN';
