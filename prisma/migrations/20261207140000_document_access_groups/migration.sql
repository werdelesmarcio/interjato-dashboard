ALTER TABLE "Document" ADD COLUMN "accessMode" TEXT NOT NULL DEFAULT 'all';

CREATE TABLE "AccessGroup" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "AccessGroup_name_key" ON "AccessGroup"("name");

CREATE TABLE "UserAccessGroup" (
    "userId" INTEGER NOT NULL,
    "groupId" INTEGER NOT NULL,
    PRIMARY KEY ("userId", "groupId"),
    CONSTRAINT "UserAccessGroup_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "UserAccessGroup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "AccessGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "UserAccessGroup_groupId_idx" ON "UserAccessGroup"("groupId");

CREATE TABLE "DocumentAccessGroup" (
    "documentId" TEXT NOT NULL,
    "groupId" INTEGER NOT NULL,
    PRIMARY KEY ("documentId", "groupId"),
    CONSTRAINT "DocumentAccessGroup_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "DocumentAccessGroup_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "AccessGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "DocumentAccessGroup_groupId_idx" ON "DocumentAccessGroup"("groupId");
