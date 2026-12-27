import express from "express";
import crypto from "crypto";
import { MercadoPagoConfig, PreApproval } from "mercadopago";
import User from "../models/User.js";
import { sendSubscriptionMail } from "../utils/mailer.js";

const router = express.Router();

const mpClient = new MercadoPagoConfig({
  accessToken: process.env.MP_ACCESS_TOKEN,
});

const preapprovalClient = new PreApproval(mpClient);

// Verificación opcional pero recomendada de firma de webhook de Mercado Pago
function verifyMpSignature(req) {
  const secret = process.env.MP_WEBHOOK_SECRET;
  if (!secret) return true; // Si aún no configuraste el secret, no bloquea en dev

  const xSignature = req.headers["x-signature"];
  const xRequestId = req.headers["x-request-id"];
  const dataId = req.query["data.id"] || req.body?.data?.id;

  if (!xSignature || !xRequestId || !dataId) return false;

  const parts = Object.fromEntries(
    String(xSignature)
      .split(",")
      .map((p) => p.trim().split("="))
      .filter(([k, v]) => k && v)
  );

  const ts = parts.ts;
  const v1 = parts.v1;
  if (!ts || !v1) return false;

  const manifest = `id:${dataId};request-id:${xRequestId};ts:${ts};`;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(manifest)
    .digest("hex");

  try {
    return crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected));
  } catch {
    return false;
  }
}

router.post("/webhook", async (req, res) => {
  try {
    if (!verifyMpSignature(req)) {
      return res.status(401).json({ error: "Firma de webhook inválida" });
    }

    const topic = req.body?.type || req.query?.type;
    const preapprovalId = req.body?.data?.id || req.query?.["data.id"];

    if (topic !== "preapproval" || !preapprovalId) {
      return res.sendStatus(200);
    }

    const subscription = await preapprovalClient.get({ id: String(preapprovalId) });
    const extRef = subscription?.external_reference || "";

    if (!extRef.startsWith("subscription_")) {
      console.warn("⚠️ external_reference inesperado:", extRef);
      return res.sendStatus(200);
    }

    const userId = extRef.replace("subscription_", "").trim();
    if (!userId) return res.sendStatus(200);

    const existingUser = await User.findById(userId).select(
      "email subscription"
    );
    if (!existingUser) {
      console.warn("⚠️ Usuario no encontrado para suscripción:", userId);
      return res.sendStatus(200);
    }

    if (subscription.status === "authorized") {
      const alreadyActiveSameMpId =
        existingUser.subscription?.isActive &&
        existingUser.subscription?.mpPreapprovalId === String(subscription.id);

      const updatedUser = await User.findByIdAndUpdate(
        userId,
        {
          subscription: {
            isActive: true,
            plan: "monthly",
            mpPreapprovalId: String(subscription.id),
            startedAt: existingUser.subscription?.startedAt || new Date(),
            validUntil: subscription.auto_recurring?.end_date || null,
            updatedAt: new Date(),
          },
        },
        { new: true }
      );

      if (!alreadyActiveSameMpId && updatedUser?.email) {
        await sendSubscriptionMail(updatedUser);
      }
    } else if (["cancelled", "paused"].includes(subscription.status)) {
      await User.findByIdAndUpdate(userId, {
        "subscription.isActive": false,
        "subscription.updatedAt": new Date(),
      });
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error("❌ Webhook suscripción:", error);
    return res.sendStatus(500);
  }
});

export default router;