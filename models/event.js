import mongoose from "mongoose";

const eventSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    category: { type: String, trim: true },
    
    // 📍 UBICACIÓN Y SEGMENTACIÓN GEOGRÁFICA
    department: { type: String, trim: true },
    neighborhood: { type: String, trim: true, default: "" },

    // 👶 FRANJA ETARIA
    ageRange: { type: String, default: "sin_limite" },

    date: { type: String, trim: true },
    time: { type: String, trim: true },

    // 💰 PRECIO DEL EVENTO
    price: {
      type: Number,
      default: 0,
      min: 0
    },
    altPrice: { type: Number },

    // 🎟️ GESTIÓN Y CONTROL DE CUPOS DINÁMICOS
    hasCapacityLimit: { type: Boolean, default: false },
    maxCapacity: { type: Number, default: 0 },
    ticketsSold: { type: Number, default: 0 },

    // 🏷️ CAMPOS DE CUPÓN DE DESCUENTO (Nuevos)
    couponCode: { type: String, trim: true, uppercase: true },
    couponDiscount: { type: Number, default: 0, min: 0, max: 100 },
    couponMaxUses: { type: Number, default: 1 },
    couponUsedCount: { type: Number, default: 0 },

    image: { type: String, default: "/img/default_event.jpg" },

    // 🔗 WhatsApp
    whatsappLink: { type: String, trim: true },
    whatsappQR: { type: String, trim: true },

    // 📊 Info opcional
    groupMembersCount: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true }
  },
  { timestamps: true }
);

export default mongoose.model("Event", eventSchema);