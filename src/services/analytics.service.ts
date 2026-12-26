import type { Document } from "mongodb";
import { getCollections } from "../config/db.js";
import type { AnalyticsResult, AnalyticsService } from "../domain/services.js";

type Row = Record<string, unknown>;

/** Returns the single aggregation row or null for an empty result set. */
function first(rows: Row[]): Row | null {
  return rows[0] ?? null;
}

function defaults(rows: Row[], zeroDefaults: Row): Row {
  return first(rows) ?? zeroDefaults;
}

function number(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function emptyBookingSummary() {
  return {
    totalBookings: 0,
    pendingRequests: 0,
    confirmedBookings: 0,
    completedEvents: 0,
    totalPaid: 0,
  };
}

export class MongoAnalyticsService implements AnalyticsService {
  async customer(customerId: string): Promise<AnalyticsResult> {
    const { bookings } = getCollections();
    const rows = (await bookings.aggregate([
      { $match: { customerId } },
      {
        $group: {
          _id: null,
          totalBookings: { $sum: 1 },
          pendingRequests: { $sum: { $cond: [{ $eq: ["$status", "Pending"] }, 1, 0] } },
          confirmedBookings: { $sum: { $cond: [{ $eq: ["$status", "Confirmed"] }, 1, 0] } },
          completedEvents: { $sum: { $cond: [{ $eq: ["$status", "Completed"] }, 1, 0] } },
          totalPaid: {
            $sum: { $cond: [{ $eq: ["$paymentStatus", "Paid"] }, "$totalAmount", 0] },
          },
        },
      },
    ]).toArray()) as unknown as Row[];

    return { scope: "customer", customerId, ...defaults(rows, emptyBookingSummary()) };
  }

  async manager(managerId: string): Promise<AnalyticsResult> {
    const { bookings, packages, transactions } = getCollections();

    const [bookingRows, packageRows, revenueRows, awaitingRows, statusRows, monthlyRows, popularRows] = await Promise.all([
      bookings.aggregate([
        { $match: { managerId } },
        {
          $group: {
            _id: null,
            totalBookingRequests: { $sum: 1 },
            confirmedBookings: { $sum: { $cond: [{ $eq: ["$status", "Confirmed"] }, 1, 0] } },
            completedEvents: { $sum: { $cond: [{ $eq: ["$status", "Completed"] }, 1, 0] } },
          },
        },
      ]).toArray() as Promise<Document[]>,
      packages.aggregate([
        { $match: { managerId, isArchived: { $ne: true } } },
        { $group: { _id: null, totalPackages: { $sum: 1 } } },
      ]).toArray() as Promise<Document[]>,
      transactions.aggregate([
        { $match: { managerId, status: "Paid" } },
        {
          $group: {
            _id: null,
            totalRevenueReceived: { $sum: "$amount" },
            successfulTransactions: { $sum: 1 },
          },
        },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        {
          $match: {
            managerId,
            status: { $in: ["Confirmed", "Preparation", "In Progress", "Completed"] },
            paymentStatus: { $in: ["Unpaid", "Pending", "Failed"] },
          },
        },
        { $count: "awaitingPayment" },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        { $match: { managerId } },
        { $group: { _id: "$status", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]).toArray() as Promise<Document[]>,
      transactions.aggregate([
        { $match: { managerId, status: "Paid" } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
            amount: { $sum: "$amount" },
            transactions: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        { $match: { managerId } },
        {
          $group: {
            _id: { packageId: "$packageId", name: "$packageName", image: "$packageImage" },
            bookings: { $sum: 1 },
          },
        },
        { $sort: { bookings: -1 } },
        { $limit: 5 },
      ]).toArray() as Promise<Document[]>,
    ]);

    return {
      scope: "manager",
      managerId,
      ...defaults(bookingRows as Row[], { totalBookingRequests: 0, confirmedBookings: 0, completedEvents: 0 }),
      totalPackages: number(first(packageRows as Row[])?.totalPackages),
      ...defaults(revenueRows as Row[], { totalRevenueReceived: 0, successfulTransactions: 0 }),
      awaitingPayment: number(first(awaitingRows as Row[])?.awaitingPayment),
      bookingStatusDistribution: statusRows.map((row) => ({ status: row._id ?? "Unknown", count: number(row.count) })),
      monthlyRevenue: monthlyRows.map((row) => ({ month: row._id ?? "Unknown", amount: number(row.amount), transactions: number(row.transactions) })),
      popularPackages: popularRows.map((row) => {
        const group = (row._id ?? {}) as Row;
        return { packageId: group.packageId ?? "", name: group.name ?? "", image: group.image ?? null, bookings: number(row.bookings) };
      }),
    };
  }

  async admin(): Promise<AnalyticsResult> {
    const { users, packages, bookings, transactions } = getCollections();

    const [userRows, packageRows, bookingRows, completedRows, revenueRows, awaitingRows, statusRows, monthlyRows, popularRows, managerRows] = await Promise.all([
      users.aggregate([{ $group: { _id: "$role", count: { $sum: 1 } } }]).toArray() as Promise<Document[]>,
      packages.aggregate([
        { $match: { isArchived: { $ne: true } } },
        { $count: "totalPackages" },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([{ $count: "totalBookings" }]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        { $match: { status: "Completed" } },
        { $count: "completedEvents" },
      ]).toArray() as Promise<Document[]>,
      transactions.aggregate([
        { $match: { status: "Paid" } },
        { $group: { _id: null, totalRevenueReceived: { $sum: "$amount" }, successfulTransactions: { $sum: 1 } } },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        {
          $match: {
            status: { $in: ["Confirmed", "Preparation", "In Progress", "Completed"] },
            paymentStatus: { $in: ["Unpaid", "Pending", "Failed"] },
          },
        },
        { $count: "awaitingPayment" },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        { $group: { _id: "$status", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]).toArray() as Promise<Document[]>,
      transactions.aggregate([
        { $match: { status: "Paid" } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } },
            amount: { $sum: "$amount" },
            transactions: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        {
          $group: {
            _id: { packageId: "$packageId", name: "$packageName", image: "$packageImage" },
            bookings: { $sum: 1 },
          },
        },
        { $sort: { bookings: -1 } },
        { $limit: 5 },
      ]).toArray() as Promise<Document[]>,
      bookings.aggregate([
        { $group: { _id: "$managerId", totalBookings: { $sum: 1 } } },
        { $sort: { totalBookings: -1 } },
      ]).toArray() as Promise<Document[]>,
    ]);

    const roleCounts: Row = {};
    for (const row of userRows as Row[]) {
      roleCounts[String(row._id ?? "unknown")] = number(row.count);
    }

    return {
      scope: "admin",
      totalRegisteredCustomers: number(roleCounts.customer),
      totalCateringManagers: number(roleCounts.manager),
      totalAdmins: number(roleCounts.admin),
      totalPackages: number(first(packageRows as Row[])?.totalPackages),
      totalBookings: number(first(bookingRows as Row[])?.totalBookings),
      totalCompletedEvents: number(first(completedRows as Row[])?.completedEvents),
      ...defaults(revenueRows as Row[], { totalRevenueReceived: 0, successfulTransactions: 0 }),
      awaitingPayment: number(first(awaitingRows as Row[])?.awaitingPayment),
      bookingStatusDistribution: statusRows.map((row) => ({ status: row._id ?? "Unknown", count: number(row.count) })),
      monthlyRevenue: monthlyRows.map((row) => ({ month: row._id ?? "Unknown", amount: number(row.amount), transactions: number(row.transactions) })),
      popularPackages: popularRows.map((row) => {
        const group = (row._id ?? {}) as Row;
        return { packageId: group.packageId ?? "", name: group.name ?? "", image: group.image ?? null, bookings: number(row.bookings) };
      }),
      bookingsPerManager: managerRows.map((row) => ({ managerId: row._id ?? "", totalBookings: number(row.totalBookings) })),
    };
  }
}

export const analyticsService = new MongoAnalyticsService();
