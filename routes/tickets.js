import express from "express";
import crypto from "crypto";
import Event from "../models/event.js";
import EventTicket from "../models/eventTicket.js";
import User from "../models/User.js";
import { protect } from "../middlewares/auth.js";
import { generateTicketQR } from "../utils/subscriptionQr.js";
import { appendTicketsToSheet } from "../services/googleSheetsService.js";
import { syncContactToHubSpot } from "../services/hubspotService.js";

const router = express.Router();

const EVENT_POPULATE_FIELDS =
  "name title price altPrice date time department neighborhood image";

// Middleware opcional para permitir compras tanto de registrados como de invitados
const protectOptional = (req, res, next) => {
  if (req.headers.authorization) {
    return protect(req, res, next);
  }
  next();
};

function formatTicketResponse(ticketDoc, fallbackUser = null) {
  const t = ticketDoc.toObject ? ticketDoc.toObject() : ticketDoc;
  const ev = t.event && typeof t.event === "object" ? t.event : null;
  const u = (t.user && typeof t.user === "object" ? t.user : null) || fallbackUser;

  const beneficiaryName =
    t.guestName && t.guestName.trim() !== ""
      ? t.guestName.trim()
      : `${u?.firstName || ""} ${u?.lastName || ""}`.trim() ||
        u?.username ||
        "Titular de la cuenta";

  return {
    ...t,
    event: ev,
    eventId: ev?._id || t.event || null,
    eventName: ev?.name || ev?.title || t.eventName || null,
    eventDate: ev?.date || null,
    eventTime: ev?.time || null,
    eventDepartment: ev?.department || null,
    eventNeighborhood: ev?.neighborhood || null,
    eventImage: ev?.image || null,
    beneficiaryName,
  };
}

// ========================================================
// 🔍 VERIFICACIÓN PÚBLICA DE ESTADO DEL TICKET (PARA EL QR)
// ========================================================
router.get("/status/:ticketId", async (req, res) => {
  try {
    const ticket = await EventTicket.findById(req.params.ticketId)
      .populate("event", "name title date")
      .populate("user", "firstName lastName username");

    if (!ticket) {
      return res.status(404).json({ error: "Ticket no encontrado" });
    }

    const eventObj = ticket.event && typeof ticket.event === "object" ? ticket.event : {};
    const eventName = eventObj.name || eventObj.title || ticket.eventName || "Evento Meet & Go";

    const eventDate = eventObj.date
      ? new Date(eventObj.date).toLocaleDateString("es-UY", {
          day: "numeric",
          month: "long",
          year: "numeric",
        })
      : "Fecha no especificada";

    let holderName = "Titular de la cuenta";
    if (ticket.guestName && ticket.guestName.trim() !== "") {
      holderName = ticket.guestName;
    } else if (ticket.user && typeof ticket.user === "object") {
      const full = `${ticket.user.firstName || ""} ${ticket.user.lastName || ""}`.trim();
      holderName = full || ticket.user.username || "Usuario Registrado";
    }

    return res.json({
      nombre: holderName,
      evento: eventName,
      fecha: eventDate,
    });
  } catch (error) {
    console.error("❌ Error verificando ticket:", error);
    return res.status(500).json({ error: "Error al leer el ticket" });
  }
});

// ========================================================
// 🟣 CREAR TICKETS EN LOTE (SOPORTA CANTIDADES MÚLTIPLES Y PRECIO AJUSTADO)
// ========================================================
router.post("/events/:eventId/tickets", protectOptional, async (req, res) => {
  try {
    const { eventId } = req.params;
    const { guestEmail, guestName, guestPhone, isGuest, quantity, overridePrice } = req.body;

    const evento = await Event.findById(eventId);
    if (!evento) {
      return res.status(404).json({ message: "Evento no encontrado" });
    }

    // 🕵️‍♂️ RECOGER EL ESTADO ACTUALIZADO DEL USUARIO DESDE MONGO
    let esSuscriptorValido = false;
    let usuarioEnDb = null;
    if (req.user && req.user._id) {
      usuarioEnDb = await User.findById(req.user._id);
      esSuscriptorValido = Boolean(
        usuarioEnDb &&
          (usuarioEnDb.isSubscriber === true ||
            usuarioEnDb.subscription?.isActive === true ||
            usuarioEnDb.roles?.includes("admin"))
      );
    }

    // ✅ Límite de 1 sola entrada para suscriptores (también protegido en backend)
    const cantidadSolicitada = parseInt(quantity, 10) || 1;
    const cantidadAComprar = esSuscriptorValido ? 1 : Math.max(1, cantidadSolicitada);

    if (esSuscriptorValido && req.user?._id) {
      const existingTicket = await EventTicket.findOne({
        user: req.user._id,
        event: eventId,
      });
      if (existingTicket) {
        return res.status(409).json({
          message: "Ya utilizaste tu entrada de suscriptor para este evento.",
        });
      }
    }

    // Validar cupos si el evento tiene límite de capacidad
    if (evento.hasCapacityLimit) {
      const disponibles = evento.maxCapacity - evento.ticketsSold;
      if (disponibles < cantidadAComprar) {
        return res.status(400).json({ message: `Solo quedan ${disponibles} cupos disponibles.` });
      }
    }

    // 🎯 ASIGNACIÓN DEFINITIVA DEL PRECIO
    let precioFinal = evento.price ?? 0;
    if (overridePrice !== undefined && overridePrice !== null) {
      precioFinal = Number(overridePrice);
    } else if (esSuscriptorValido) {
      precioFinal = evento.altPrice ?? 0;
    }

    // 🛒 ID DE CARRITO ÚNICO
    const idLoteCompra = crypto.randomBytes(12).toString("hex");
    const ticketsCreados = [];
    const filasParaSheets = [];

    let compradorNombre = "";
    let compradorEmail = "";
    let compradorTelefono = "";

    const nombreDelEvento = evento.name || evento.title || "Evento Meet & Go";

    // 🔄 BUCLE: Creación de pases individuales
    for (let i = 0; i < cantidadAComprar; i++) {
      const qrUnicoIndividual = crypto.randomBytes(16).toString("hex");

      const ticketData = {
        event: eventId,
        eventName: nombreDelEvento,
        qrCode: qrUnicoIndividual,
        cartId: idLoteCompra,
        accessType: esSuscriptorValido ? "subscription" : "single-event",
        payment: {
          status: precioFinal === 0 ? "free" : "pending",
          amount: precioFinal,
        },
      };

      // Manejo de roles (Invitado vs Registrado)
      if (isGuest === true || isGuest === "true" || !req.user) {
        ticketData.isGuest = true;
        ticketData.guestEmail = guestEmail;
        ticketData.guestName = guestName;
        ticketData.guestPhone = guestPhone;

        compradorNombre = guestName || "Invitado";
        compradorEmail = guestEmail || "";
        compradorTelefono = guestPhone || "";
      } else {
        ticketData.user = req.user._id;
        ticketData.isGuest = false;

        compradorNombre =
          `${usuarioEnDb?.firstName || ""} ${usuarioEnDb?.lastName || ""}`.trim() ||
          usuarioEnDb?.username ||
          "Usuario Registrado";
        compradorEmail = usuarioEnDb?.email || "";
        compradorTelefono = usuarioEnDb?.phone || "";
      }

      // 1. Instanciar ticket para obtener ID
      const nuevoTicket = new EventTicket(ticketData);

      // 2. Generar la imagen DataURL del QR
      const { qrImage } = await generateTicketQR(nuevoTicket._id);
      nuevoTicket.qrImage = qrImage;

      // 3. Guardar ticket en Base de Datos
      await nuevoTicket.save();
      await nuevoTicket.populate("event", EVENT_POPULATE_FIELDS);
      ticketsCreados.push(formatTicketResponse(nuevoTicket, usuarioEnDb));

      // 🟢 Armar la fila para Google Sheets
      filasParaSheets.push([
        new Date().toISOString().split("T")[0],
        nuevoTicket._id.toString(),
        compradorNombre,
        compradorEmail,
        nombreDelEvento,
        precioFinal,
        precioFinal === 0 ? "Gratis" : "Pendiente de Pago",
      ]);
    }

    // 🔥 ACTUALIZACIÓN DE CUPOS
    await Event.findByIdAndUpdate(eventId, {
      $inc: { ticketsSold: cantidadAComprar },
    });

    // 📊 ENVIAR A GOOGLE SHEETS
    if (filasParaSheets.length > 0) {
      appendTicketsToSheet(filasParaSheets, nombreDelEvento);
    }

    // 🎯 SINCRONIZAR CON HUBSPOT
    if (compradorEmail) {
      const partesNombre = compradorNombre.trim().split(" ");
      const primerNombre = partesNombre[0] || compradorNombre;
      const apellido = partesNombre.slice(1).join(" ") || "";

      syncContactToHubSpot({
        email: compradorEmail,
        firstName: primerNombre,
        lastName: apellido,
        phone: compradorTelefono,
        lastEventBought: nombreDelEvento,
        isSubscriber: esSuscriptorValido,
      });
    }

    console.log(
      `✅ [BACKEND] Creados con éxito ${cantidadAComprar} tickets (Monto unitario: $${precioFinal}) para lote: ${idLoteCompra}`
    );

    return res.status(201).json({ tickets: ticketsCreados });
  } catch (error) {
    if (error?.code === 11000) {
      return res.status(409).json({
        message: "Ya tenés una entrada registrada para este evento.",
      });
    }
    console.error("❌ Error creando lote de tickets:", error);
    return res.status(500).json({ message: "Error interno al procesar la reserva de pases" });
  }
});

// ========================================================
// 🟢 OBTENER TODOS LOS TICKETS (Para el Panel de Administración)
// ========================================================
router.get("/tickets", protect, async (req, res) => {
  try {
    if (!req.user.isOrganizer && !req.user.roles?.includes("admin")) {
      return res.status(403).json({ message: "Acceso denegado. No tienes permisos." });
    }

    const tickets = await EventTicket.find()
      .populate("event", EVENT_POPULATE_FIELDS)
      .populate("user", "firstName lastName username email phone")
      .sort({ createdAt: -1 });

    return res.json(tickets.map((t) => formatTicketResponse(t)));
  } catch (error) {
    console.error("❌ Error al obtener el listado global de tickets:", error);
    return res.status(500).json({ message: "Error interno del servidor al procesar la lista" });
  }
});

// ========================================================
// 🎟️ OBTENER TICKETS DEL USUARIO ACTUAL (Para My-Tickets)
// ========================================================
router.get("/my", protect, async (req, res) => {
  try {
    const userId = req.user._id;
    const userEmail = req.user.email;

    const query = {
      $or: [{ user: userId }],
    };

    if (userEmail) {
      query.$or.push({ guestEmail: userEmail.toLowerCase() });
    }

    const tickets = await EventTicket.find(query)
      .populate("event", EVENT_POPULATE_FIELDS)
      .populate("user", "firstName lastName username email")
      .sort({ createdAt: -1 });

    return res.json(tickets.map((t) => formatTicketResponse(t, req.user)));
  } catch (error) {
    console.error("❌ Error al obtener los tickets del usuario:", error);
    return res.status(500).json({ message: "Error interno al recuperar tus pases." });
  }
});

export default router;