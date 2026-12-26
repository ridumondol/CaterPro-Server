import type {
  BookingDocument,
  CategoryDocument,
  ContactMessageDocument,
  IdValue,
  ManagerSnapshot,
  MenuItemDocument,
  PackageDocument,
  ReviewDocument,
  TransactionDocument,
  UserDocument,
} from "./types.js";

export function toId(value: IdValue | undefined): string {
  if (value === undefined || value === null) return "";
  return String(value);
}

export function serializeUser(user: UserDocument) {
  return {
    id: toId(user._id),
    name: user.name,
    email: user.email,
    emailVerified: Boolean(user.emailVerified),
    image: user.image ?? null,
    role: user.role ?? "customer",
    isActive: user.isActive !== false,
    phone: user.phone ?? null,
    address: user.address ?? null,
    businessProfile: user.businessProfile ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

export function managerSnapshotFromUser(user: UserDocument): ManagerSnapshot {
  return {
    id: toId(user._id),
    name: user.name,
    businessName: user.businessProfile?.businessName || user.name,
    businessPhone: user.businessProfile?.businessPhone ?? user.phone ?? null,
    businessAddress: user.businessProfile?.businessAddress ?? user.address ?? null,
  };
}

export function serializeCategory(category: CategoryDocument) {
  return {
    id: toId(category._id),
    name: category.name,
    slug: category.slug,
    description: category.description ?? "",
    image: category.image ?? null,
    isActive: category.isActive !== false,
    createdAt: category.createdAt,
    updatedAt: category.updatedAt,
  };
}

export function serializeMenuItems(items: MenuItemDocument[] = []) {
  return items.map((item, index) => ({
    id: item.id || `menu-${index + 1}`,
    name: item.name,
    description: item.description ?? "",
    category: item.category,
    image: item.image ?? null,
  }));
}

export function serializePackage(item: PackageDocument) {
  return {
    id: toId(item._id),
    name: item.name,
    description: item.description ?? "",
    image: item.image ?? null,
    images: item.images ?? [],
    category: item.categoryName || item.categorySlug || "",
    categoryId: item.categoryId,
    pricePerPerson: item.pricePerPerson,
    minimumGuests: item.minimumGuests,
    isAvailable: item.isAvailable !== false,
    isActive: item.isActive !== false,
    isArchived: Boolean(item.isArchived),
    isFeatured: Boolean(item.isFeatured),
    menuItems: serializeMenuItems(item.menuItems),
    additionalInformation: item.additionalInformation ?? "",
    manager: {
      name: item.manager?.name ?? "",
      businessName: item.manager?.businessName ?? item.manager?.name ?? "",
      businessPhone: item.manager?.businessPhone ?? null,
      businessAddress: item.manager?.businessAddress ?? null,
    },
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function serializeBooking(booking: BookingDocument) {
  return {
    id: toId(booking._id),
    bookingCode: booking.bookingCode,
    customerId: booking.customerId,
    customerName: booking.customerName,
    customerEmail: booking.customerEmail,
    managerId: booking.managerId,
    packageId: booking.packageId,
    packageName: booking.packageName,
    packageImage: booking.packageImage ?? null,
    packageDescription: booking.packageDescription ?? "",
    eventType: booking.eventType,
    eventDate: booking.eventDate,
    eventLocation: booking.eventLocation,
    guestCount: booking.guestCount,
    specialRequirements: booking.specialRequirements ?? "",
    pricePerPerson: booking.pricePerPersonSnapshot,
    minimumGuests: booking.minimumGuestsSnapshot,
    menuItems: serializeMenuItems(booking.menuItemsSnapshot),
    totalAmount: booking.totalAmount,
    status: booking.status,
    paymentStatus: booking.paymentStatus,
    awaitingPayment:
      ["Confirmed", "Preparation", "In Progress", "Completed"].includes(booking.status) &&
      booking.paymentStatus !== "Paid" && booking.paymentStatus !== "Refunded",
    transactionId: booking.transactionId ?? null,
    cancellationReason: booking.cancellationReason ?? null,
    rejectionReason: booking.rejectionReason ?? null,
    manager: booking.managerSnapshot ?? null,
    createdAt: booking.createdAt,
    updatedAt: booking.updatedAt,
    completedAt: booking.completedAt ?? null,
  };
}

export function serializeTransaction(transaction: TransactionDocument) {
  return {
    id: toId(transaction._id),
    transactionId: transaction.transactionId,
    bookingId: transaction.bookingId,
    bookingCode: transaction.bookingCode,
    customerId: transaction.customerId,
    customerName: transaction.customerName ?? "",
    managerId: transaction.managerId,
    amount: transaction.amount,
    currency: transaction.currency,
    paymentMethod: transaction.paymentMethod,
    status: transaction.status,
    gatewaySessionKey: transaction.gatewaySessionKey ?? null,
    gatewayUrl: transaction.gatewayUrl ?? null,
    failureReason: transaction.failureReason ?? null,
    createdAt: transaction.createdAt,
    updatedAt: transaction.updatedAt,
    paidAt: transaction.paidAt ?? null,
  };
}

export function serializeReview(review: ReviewDocument) {
  return {
    id: toId(review._id),
    bookingId: review.bookingId,
    packageId: review.packageId,
    customerId: review.customerId,
    customerName: review.customerName,
    rating: review.rating,
    comment: review.comment,
    isFeatured: Boolean(review.isFeatured),
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
  };
}

export function serializeContact(message: ContactMessageDocument) {
  return {
    id: toId(message._id),
    name: message.name,
    email: message.email,
    subject: message.subject,
    message: message.message,
    isRead: Boolean(message.isRead),
    createdAt: message.createdAt,
  };
}
