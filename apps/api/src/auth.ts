import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import type { FastifyReply, FastifyRequest } from "fastify";
import { prisma } from "./db.js";
import { HttpError } from "./errors.js";

const secret = () => new TextEncoder().encode(process.env.JWT_SECRET ?? "dev-jwt-secret-change-in-production");

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

export async function signToken(payload: { sub: string; shopId: string | null; role: string }) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("14d")
    .sign(secret());
}

export async function readAuth(req: FastifyRequest) {
  const header = req.headers.authorization;
  const bearer = header?.startsWith("Bearer ") ? header.slice(7) : null;
  const cookie = (req as FastifyRequest & { cookies?: Record<string, string> }).cookies?.bb_session;
  const token = bearer || cookie;
  if (!token) throw new HttpError(401, "UNAUTHENTICATED", "Sign in required.");
  try {
    const { payload } = await jwtVerify(token, secret());
    return { userId: String(payload.sub), shopId: (payload.shopId as string | null) ?? null, role: String(payload.role) };
  } catch {
    throw new HttpError(401, "UNAUTHENTICATED", "Session expired.");
  }
}

export async function requireUser(req: FastifyRequest) {
  const auth = await readAuth(req);
  const user = await prisma.user.findUnique({ where: { id: auth.userId }, include: { shop: true } });
  if (!user) throw new HttpError(401, "UNAUTHENTICATED", "Unknown user.");
  return user;
}

export async function requireAdmin(req: FastifyRequest) {
  const user = await requireUser(req);
  if (!["SHOP_OWNER", "SHOP_STAFF", "PLATFORM_ADMIN"].includes(user.role)) {
    throw new HttpError(403, "FORBIDDEN", "Admin only.");
  }
  return user;
}

export function setSession(reply: FastifyReply, token: string) {
  reply.setCookie("bb_session", token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 14 * 24 * 3600,
  });
}
