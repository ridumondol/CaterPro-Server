import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Document } from "mongodb";

const { getCollectionsMock } = vi.hoisted(() => ({
  getCollectionsMock: vi.fn(),
}));

vi.mock("../src/config/db.js", () => ({
  getCollections: getCollectionsMock,
}));

import { MongoAnalyticsService } from "../src/services/analytics.service.js";

type Pipeline = Document[];

function fakeCollection(sequences: Document[][]) {
  const aggregate = vi.fn((pipeline: Pipeline) => {
    const rows = sequences.shift() ?? [];
    return { toArray: async () => rows };
  });
  return { aggregate, sequences };
}

function setCollections(collections: Record<string, ReturnType<typeof fakeCollection>>) {
  getCollectionsMock.mockReturnValue(collections);
}

describe("Phase 4 Mongo analytics aggregation pipelines", () => {
  beforeEach(() => {
    getCollectionsMock.mockReset();
  });

  it("uses an aggregation pipeline for customer summary and paid totals", async () => {
    const bookings = fakeCollection([
      [{ totalBookings: 3, pendingRequests: 1, confirmedBookings: 1, completedEvents: 1, totalPaid: 900 }],
    ]);
    setCollections({ bookings });

    const result = await new MongoAnalyticsService().customer("customer-1");

    expect(result).toMatchObject({
      scope: "customer",
      customerId: "customer-1",
      totalBookings: 3,
      pendingRequests: 1,
      confirmedBookings: 1,
      completedEvents: 1,
      totalPaid: 900,
    });
    expect(bookings.aggregate).toHaveBeenCalledTimes(1);
    const pipeline = bookings.aggregate.mock.calls[0][0] as Pipeline;
    expect(pipeline[0]).toMatchObject({ $match: { customerId: "customer-1" } });
    const group = (pipeline[1] as { $group: Record<string, unknown> }).$group;
    expect(JSON.stringify(group.totalPaid)).toContain("$cond");
  });

  it("builds manager revenue, status, monthly, and popularity aggregations", async () => {
    const bookings = fakeCollection([
      [{ totalBookingRequests: 5, confirmedBookings: 2, completedEvents: 1 }],
      [{ awaitingPayment: 1 }],
      [{ _id: "Confirmed", count: 2 }],
      [{ _id: { packageId: "pkg-1", name: "Package One", image: null }, bookings: 4 }],
    ]);
    const packages = fakeCollection([[{ totalPackages: 3 }]]);
    const transactions = fakeCollection([
      [{ totalRevenueReceived: 1000, successfulTransactions: 2 }],
      [{ _id: "2026-06", amount: 1000, transactions: 2 }],
    ]);
    setCollections({ bookings, packages, transactions });

    const result = await new MongoAnalyticsService().manager("manager-1");

    expect(result).toMatchObject({
      scope: "manager",
      managerId: "manager-1",
      totalBookingRequests: 5,
      confirmedBookings: 2,
      completedEvents: 1,
      totalPackages: 3,
      totalRevenueReceived: 1000,
      successfulTransactions: 2,
      awaitingPayment: 1,
      bookingStatusDistribution: [{ status: "Confirmed", count: 2 }],
      monthlyRevenue: [{ month: "2026-06", amount: 1000, transactions: 2 }],
      popularPackages: [{ packageId: "pkg-1", name: "Package One", bookings: 4 }],
    });

    const pipelines = bookings.aggregate.mock.calls.map((call) => call[0] as Pipeline);
    expect(pipelines[0][0]).toMatchObject({ $match: { managerId: "manager-1" } });
    expect(pipelines[1]).toContainEqual({ $count: "awaitingPayment" });
    expect(pipelines[2][1]).toHaveProperty("$group._id", "$status");
    expect(pipelines[3]).toContainEqual({ $limit: 5 });

    const transactionPipelines = transactions.aggregate.mock.calls.map((call) => call[0] as Pipeline);
    expect(transactionPipelines[0][0]).toMatchObject({ $match: { managerId: "manager-1", status: "Paid" } });
    expect(JSON.stringify(transactionPipelines[1])).toContain("$dateToString");
  });

  it("builds platform-wide admin aggregations including bookings per manager", async () => {
    const users = fakeCollection([
      [
        { _id: "customer", count: 4 },
        { _id: "manager", count: 2 },
        { _id: "admin", count: 1 },
      ],
    ]);
    const packages = fakeCollection([[{ totalPackages: 3 }]]);
    const bookings = fakeCollection([
      [{ totalBookings: 10 }],
      [{ completedEvents: 6 }],
      [{ awaitingPayment: 2 }],
      [{ _id: "Completed", count: 6 }],
      [{ _id: { packageId: "pkg-1", name: "Package One", image: null }, bookings: 5 }],
      [{ _id: "manager-1", totalBookings: 7 }],
    ]);
    const transactions = fakeCollection([
      [{ totalRevenueReceived: 5000, successfulTransactions: 5 }],
      [{ _id: "2026-06", amount: 5000, transactions: 5 }],
    ]);
    setCollections({ users, packages, bookings, transactions });

    const result = await new MongoAnalyticsService().admin();

    expect(result).toMatchObject({
      scope: "admin",
      totalRegisteredCustomers: 4,
      totalCateringManagers: 2,
      totalAdmins: 1,
      totalPackages: 3,
      totalBookings: 10,
      totalCompletedEvents: 6,
      totalRevenueReceived: 5000,
      successfulTransactions: 5,
      awaitingPayment: 2,
      bookingStatusDistribution: [{ status: "Completed", count: 6 }],
      monthlyRevenue: [{ month: "2026-06", amount: 5000, transactions: 5 }],
      popularPackages: [{ packageId: "pkg-1", name: "Package One", bookings: 5 }],
      bookingsPerManager: [{ managerId: "manager-1", totalBookings: 7 }],
    });

    const bookingPipelines = bookings.aggregate.mock.calls.map((call) => call[0] as Pipeline);
    expect(bookingPipelines[0]).toContainEqual({ $count: "totalBookings" });
    expect(bookingPipelines[5][0]).toHaveProperty("$group._id", "$managerId");
    expect(users.aggregate).toHaveBeenCalledTimes(1);
  });

  it("returns explicit zero-value fallbacks when customer, manager, and admin collections are empty", async () => {
    const empty = () => fakeCollection([]);
    setCollections({
      users: empty(),
      packages: empty(),
      bookings: empty(),
      transactions: empty(),
      reviews: empty(),
      categories: empty(),
    });

    const service = new MongoAnalyticsService();

    const customer = await service.customer("customer-empty");
    expect(customer).toEqual({
      scope: "customer",
      customerId: "customer-empty",
      totalBookings: 0,
      pendingRequests: 0,
      confirmedBookings: 0,
      completedEvents: 0,
      totalPaid: 0,
    });

    const manager = await service.manager("manager-empty");
    expect(manager).toEqual({
      scope: "manager",
      managerId: "manager-empty",
      totalBookingRequests: 0,
      confirmedBookings: 0,
      completedEvents: 0,
      totalPackages: 0,
      totalRevenueReceived: 0,
      successfulTransactions: 0,
      awaitingPayment: 0,
      bookingStatusDistribution: [],
      monthlyRevenue: [],
      popularPackages: [],
    });

    const admin = await service.admin();
    expect(admin).toEqual({
      scope: "admin",
      totalRegisteredCustomers: 0,
      totalCateringManagers: 0,
      totalAdmins: 0,
      totalPackages: 0,
      totalBookings: 0,
      totalCompletedEvents: 0,
      totalRevenueReceived: 0,
      successfulTransactions: 0,
      awaitingPayment: 0,
      bookingStatusDistribution: [],
      monthlyRevenue: [],
      popularPackages: [],
      bookingsPerManager: [],
    });

    for (const value of [...Object.values(customer), ...Object.values(manager), ...Object.values(admin)]) {
      if (typeof value === "number") {
        expect(Number.isNaN(value)).toBe(false);
        expect(value).toBe(0);
      }
    }
  });
});
