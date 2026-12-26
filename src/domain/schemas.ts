import { z } from "zod";

const optionalUrl = z.url("Must be a valid URL").nullable().optional();

export const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const futureIsoDate = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), "Event date must be a valid ISO date")
  .transform((value) => new Date(value))
  .refine((value) => value.getTime() > Date.now(), "Event date must be in the future");

export const menuItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80).optional(),
    name: z.string().trim().min(2).max(120),
    description: z.string().trim().min(3).max(500),
    category: z.string().trim().min(2).max(60),
    image: optionalUrl,
  })
  .strict();

export const createCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase words separated by hyphens")
      .optional(),
    description: z.string().trim().max(500).default(""),
    image: optionalUrl,
    isActive: z.boolean().default(true),
  })
  .strict();

export const updateCategorySchema = z
  .object({
    name: z.string().trim().min(2).max(80).optional(),
    slug: z
      .string()
      .trim()
      .min(2)
      .max(80)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase words separated by hyphens")
      .optional(),
    description: z.string().trim().max(500).optional(),
    image: optionalUrl,
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "Provide at least one field to update");

export const packageQuerySchema = pageQuerySchema.extend({
  search: z.string().trim().max(120).optional(),
  category: z.string().trim().max(120).optional(),
  minPrice: z.coerce.number().nonnegative().optional(),
  maxPrice: z.coerce.number().positive().optional(),
  sort: z.enum(["price_asc", "price_desc"]).optional(),
  featured: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true")
    .optional(),
});

export const createPackageSchema = z
  .object({
    name: z.string().trim().min(2).max(140),
    description: z.string().trim().min(10).max(2000),
    categoryId: z.string().trim().min(1),
    image: optionalUrl,
    additionalImages: z.array(z.url()).max(10).default([]),
    pricePerPerson: z.number().positive().max(1_000_000),
    minimumGuests: z.number().int().positive().max(100_000),
    menuItems: z.array(menuItemSchema).min(1).max(50),
    additionalInformation: z.string().trim().max(2000).default(""),
    isAvailable: z.boolean().default(true),
    isFeatured: z.boolean().default(false),
  })
  .strict();

export const updatePackageSchema = z
  .object({
    name: z.string().trim().min(2).max(140).optional(),
    description: z.string().trim().min(10).max(2000).optional(),
    categoryId: z.string().trim().min(1).optional(),
    image: optionalUrl,
    additionalImages: z.array(z.url()).max(10).optional(),
    pricePerPerson: z.number().positive().max(1_000_000).optional(),
    minimumGuests: z.number().int().positive().max(100_000).optional(),
    menuItems: z.array(menuItemSchema).min(1).max(50).optional(),
    additionalInformation: z.string().trim().max(2000).optional(),
    isAvailable: z.boolean().optional(),
    isFeatured: z.boolean().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "Provide at least one field to update");

export const createBookingSchema = z
  .object({
    packageId: z.string().trim().min(1),
    eventType: z.string().trim().min(2).max(80),
    eventDate: futureIsoDate,
    eventLocation: z.string().trim().min(5).max(250),
    guestCount: z.number().int().positive().max(100_000),
    specialRequirements: z.string().trim().max(1000).default(""),
  })
  .strict();

const bookingDecisionSchema = z
  .object({
    reason: z.string().trim().max(300).optional(),
  })
  .strict();

export const rejectBookingSchema = bookingDecisionSchema.refine(
  (value) => Boolean(value.reason),
  "A reason is required when rejecting a request"
);

export const cancelBookingSchema = bookingDecisionSchema;

export const bookingStatusSchema = z
  .object({
    status: z.enum(["Confirmed", "Preparation", "In Progress", "Completed"]),
  })
  .strict();

export const bookingQuerySchema = pageQuerySchema.extend({
  status: z
    .enum(["Pending", "Confirmed", "Rejected", "Preparation", "In Progress", "Completed", "Cancelled"])
    .optional(),
  paymentStatus: z.enum(["Unpaid", "Pending", "Paid", "Failed", "Refunded"]).optional(),
  customerName: z.string().trim().max(120).optional(),
  managerId: z.string().trim().max(120).optional(),
  eventDate: z.string().trim().max(40).optional(),
});

export const initiatePaymentSchema = z
  .object({
    bookingId: z.string().trim().min(1),
    gateway: z
      .preprocess(
        (value) =>
          typeof value === "string" ? value.trim().toLowerCase() : value,
        z
          .enum(["sslcommerz", "stripe"])
          .transform((value) =>
            value === "stripe" ? ("Stripe" as const) : ("SSLCommerz" as const)
          )
      )
      .optional(),
  })
  .strict();

export const verifyPaymentSchema = z
  .object({
    transactionId: z.string().trim().min(1),
    valId: z.string().trim().min(1).optional(),
  })
  .strict();

export const sslcommerzIpnSchema = z
  .object({
    tran_id: z.string().trim().optional(),
    val_id: z.string().trim().optional(),
    status: z.string().trim().optional(),
  })
  .passthrough();

export const transactionQuerySchema = pageQuerySchema.extend({
  status: z.enum(["Pending", "Paid", "Failed", "Refunded"]).optional(),
  bookingId: z.string().trim().max(120).optional(),
});

export const createReviewSchema = z
  .object({
    bookingId: z.string().trim().min(1),
    rating: z.number().int().min(1).max(5),
    comment: z.string().trim().min(5).max(2000),
  })
  .strict();

export const reviewQuerySchema = pageQuerySchema.extend({
  packageId: z.string().trim().optional(),
  featured: z
    .enum(["true", "false"])
    .optional()
    .transform((value) => value === "true")
    .optional(),
});

export const adminUserQuerySchema = pageQuerySchema.extend({
  role: z.enum(["customer", "manager", "admin"]).optional(),
  search: z.string().trim().max(120).optional(),
});

export const createManagerSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    email: z.email(),
    password: z.string().trim().min(8).max(128),
    phone: z.string().trim().max(30).optional(),
    businessName: z.string().trim().min(2).max(120),
    businessDescription: z.string().trim().max(500).default(""),
    businessPhone: z.string().trim().max(30).optional(),
    businessAddress: z.string().trim().max(250).optional(),
    businessImage: optionalUrl,
  })
  .strict();

export const changeRoleSchema = z
  .object({
    role: z.enum(["customer", "manager", "admin"]),
  })
  .strict();

export const setActiveSchema = z
  .object({
    isActive: z.boolean(),
  })
  .strict();

export const aiAssistantSchema = z
  .object({
    message: z.string().trim().min(5).max(2000),
  })
  .strict();

export const contactSchema = z
  .object({
    name: z.string().trim().min(2).max(80),
    email: z.email(),
    subject: z.string().trim().min(3).max(140),
    message: z.string().trim().min(10).max(2000),
  })
  .strict();

export type CreateCategoryInput = z.infer<typeof createCategorySchema>;
export type UpdateCategoryInput = z.infer<typeof updateCategorySchema>;
export type CreatePackageInput = z.infer<typeof createPackageSchema>;
export type UpdatePackageInput = z.infer<typeof updatePackageSchema>;
export type CreateBookingInput = z.infer<typeof createBookingSchema>;
export type CreateManagerInput = z.infer<typeof createManagerSchema>;
export type PackageQueryInput = z.infer<typeof packageQuerySchema>;
export type BookingQueryInput = z.infer<typeof bookingQuerySchema>;
export type TransactionQueryInput = z.infer<typeof transactionQuerySchema>;
export type AdminUserQueryInput = z.infer<typeof adminUserQuerySchema>;
export type CreateReviewInput = z.infer<typeof createReviewSchema>;
