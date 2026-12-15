import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  pgPool: Pool | undefined;
};

export function normalizeConnectionString(rawUrl?: string): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    if (process.env.NEXT_PHASE === "phase-production-build") {
      return "postgresql://build:build@localhost:5432/build_placeholder";
    }
    throw new Error("DATABASE_URL environment variable is required.");
  }

  // Handle database passwords that contain unescaped '@' without double-encoding %XX sequences
  const match = trimmed.match(/^(postgres(?:ql)?:\/\/[^:]+:)(.*)(@[^@]+:\d+\/.*)$/i);
  if (match) {
    const [, prefix, password, suffix] = match;
    try {
      const decoded = decodeURIComponent(password);
      if (decoded !== password) {
        return `${prefix}${encodeURIComponent(decoded)}${suffix}`;
      }
    } catch {
      // Literal '%' not part of a valid percent-encoded sequence; encode raw password below
    }
    return `${prefix}${encodeURIComponent(password)}${suffix}`;
  }

  return trimmed;
}

const connectionString = normalizeConnectionString(process.env.DATABASE_URL);
export const pgPool =
  globalForPrisma.pgPool ??
  new Pool({
    connectionString,
    max: Number(process.env.PG_POOL_MAX ?? 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 15_000,
  });

const adapter = new PrismaPg(pgPool);

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log:
      process.env.NODE_ENV === "development"
        ? ["error", "warn"]
        : ["error"],
  });

globalForPrisma.pgPool = pgPool;
globalForPrisma.prisma = prisma;
