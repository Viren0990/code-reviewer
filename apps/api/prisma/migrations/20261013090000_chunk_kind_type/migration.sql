-- AlterEnum
-- TYPE covers interfaces, type aliases and enums. Adding an enum value is
-- additive: existing rows and existing code paths are unaffected.
ALTER TYPE "chunk_kind" ADD VALUE 'TYPE';
