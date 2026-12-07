-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Document" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "icon" TEXT NOT NULL,
    "rev" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "approvedBy" TEXT NOT NULL DEFAULT 'Não identificado',
    "approverRole" TEXT,
    "needsReview" BOOLEAN NOT NULL DEFAULT true,
    "userApprovalStatus" TEXT NOT NULL DEFAULT 'Pendente',
    "auditorViewedAt" TEXT,
    "auditViewedBy" TEXT,
    "hasNonConformity" BOOLEAN NOT NULL DEFAULT false,
    "nonConformityResolvedAt" TEXT,
    "contentHtml" TEXT NOT NULL,
    "sourceFile" TEXT NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "updatedAt" DATETIME NOT NULL
);
INSERT INTO "new_Document" ("approvedBy", "approverRole", "auditViewedBy", "auditorViewedAt", "category", "contentHtml", "date", "hasNonConformity", "icon", "id", "needsReview", "nonConformityResolvedAt", "rev", "sourceFile", "sourceHash", "title", "updatedAt", "userApprovalStatus") SELECT "approvedBy", "approverRole", "auditViewedBy", "auditorViewedAt", "category", "contentHtml", "date", coalesce("hasNonConformity", false) AS "hasNonConformity", "icon", "id", "needsReview", "nonConformityResolvedAt", "rev", "sourceFile", "sourceHash", "title", "updatedAt", coalesce("userApprovalStatus", 'Pendente') AS "userApprovalStatus" FROM "Document";
DROP TABLE "Document";
ALTER TABLE "new_Document" RENAME TO "Document";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
