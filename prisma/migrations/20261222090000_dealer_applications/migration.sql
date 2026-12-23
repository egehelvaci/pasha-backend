-- CreateEnum
CREATE TYPE "DealerApplicationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "dealer_applications" (
    "id" TEXT NOT NULL,
    "store_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "status" "DealerApplicationStatus" NOT NULL DEFAULT 'PENDING',
    "whatsapp_opt_in" BOOLEAN NOT NULL DEFAULT false,
    "whatsapp_phone" VARCHAR(20),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewed_at" TIMESTAMP(3),
    "reviewed_by" TEXT,

    CONSTRAINT "dealer_applications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "dealer_applications_store_id_key" ON "dealer_applications"("store_id");

-- CreateIndex
CREATE UNIQUE INDEX "dealer_applications_user_id_key" ON "dealer_applications"("user_id");

-- CreateIndex
CREATE INDEX "dealer_applications_status_created_at_idx" ON "dealer_applications"("status", "created_at");

-- AddForeignKey
ALTER TABLE "dealer_applications" ADD CONSTRAINT "dealer_applications_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "Store"("store_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "dealer_applications" ADD CONSTRAINT "dealer_applications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("user_id") ON DELETE CASCADE ON UPDATE CASCADE;
