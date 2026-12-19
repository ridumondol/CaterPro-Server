import dotenv from "dotenv";
import { ObjectId } from "mongodb";
import {
  closeDatabase,
  connectDatabase,
  ensureAppIndexes,
  getCollections,
} from "../config/db.js";

dotenv.config();

const categories = [
  { seedKey: "sample-category-wedding", name: "Wedding Catering", slug: "wedding-catering", description: "Elegant menus for ceremonies and wedding receptions.", image: "/images/wedding-catering.jpg" },
  { seedKey: "sample-category-corporate", name: "Corporate Catering", slug: "corporate-catering", description: "Reliable catering for meetings, conferences and team events.", image: "/images/corporate-catering.jpg" },
  { seedKey: "sample-category-birthday", name: "Birthday Party Catering", slug: "birthday-party-catering", description: "Colorful and flexible food menus for birthday celebrations.", image: "/images/birthday-catering.jpg" },
  { seedKey: "sample-category-outdoor", name: "Outdoor Event Catering", slug: "outdoor-event-catering", description: "Fresh, portable menus prepared for outdoor gatherings.", image: "/images/outdoor-catering.jpg" },
  { seedKey: "sample-category-family", name: "Family Gathering Catering", slug: "family-gathering-catering", description: "Comfortable family-style menus for reunions and private events.", image: "/images/family-catering.jpg" },
];

const packageDefinitions = [
  { seedKey: "sample-wedding-feast", name: "Royal Wedding Feast", category: "wedding-catering", image: "/images/wedding-catering.jpg", price: 950, minimum: 100, description: "A premium wedding buffet with traditional favorites, elegant starters and desserts.", menu: [["Royal Chicken Roast", "Main Course"], ["Beef Tehari", "Main Course"], ["Chicken Samosa", "Appetizer"], ["Firni", "Dessert"], ["Mint Lemonade", "Beverage"]] },
  { seedKey: "sample-wedding-garden", name: "Garden Wedding Menu", category: "wedding-catering", image: "/images/outdoor-catering.jpg", price: 780, minimum: 80, description: "A polished outdoor wedding menu with fresh salads, grilled selections and dessert.", menu: [["Grilled Chicken", "Main Course"], ["Garden Salad", "Appetizer"], ["Vegetable Rice", "Main Course"], ["Fruit Custard", "Dessert"]] },
  { seedKey: "sample-corporate-express", name: "Corporate Executive Lunch", category: "corporate-catering", image: "/images/corporate-catering.jpg", price: 520, minimum: 25, description: "A dependable executive lunch designed for conferences and business meetings.", menu: [["Chicken Korma", "Main Course"], ["Plain Rice", "Main Course"], ["Chicken Salad", "Appetizer"], ["Coffee", "Beverage"]] },
  { seedKey: "sample-corporate-brunch", name: "Team Brunch Box", category: "corporate-catering", image: "/images/buffet-food.jpg", price: 390, minimum: 20, description: "Convenient individual brunch boxes for team meetings and workshops.", menu: [["Chicken Sandwich", "Main Course"], ["Mini Samosa", "Appetizer"], ["Fresh Fruit", "Dessert"], ["Tea", "Beverage"]] },
  { seedKey: "sample-birthday-kids", name: "Birthday Celebration Party", category: "birthday-party-catering", image: "/images/birthday-catering.jpg", price: 450, minimum: 30, description: "A joyful party menu with crowd-pleasing bites, snacks and desserts.", menu: [["Chicken Burger", "Main Course"], ["French Fries", "Side"], ["Chicken Nuggets", "Appetizer"], ["Chocolate Cake", "Dessert"]] },
  { seedKey: "sample-birthday-evening", name: "Birthday Evening Buffet", category: "birthday-party-catering", image: "/images/buffet-food.jpg", price: 680, minimum: 40, description: "A generous evening buffet for family and friend birthday celebrations.", menu: [["BBQ Chicken", "Main Course"], ["Fried Rice", "Main Course"], ["Chicken Wings", "Appetizer"], ["Pastry", "Dessert"]] },
  { seedKey: "sample-outdoor-picnic", name: "Outdoor Picnic Spread", category: "outdoor-event-catering", image: "/images/outdoor-catering.jpg", price: 620, minimum: 50, description: "A portable outdoor menu with grilled dishes, sides and refreshing drinks.", menu: [["Chicken Grill", "Main Course"], ["Vegetable Pasta", "Main Course"], ["Coleslaw", "Side"], ["Soft Drinks", "Beverage"]] },
  { seedKey: "sample-family-river", name: "Family Reunion Buffet", category: "family-gathering-catering", image: "/images/family-catering.jpg", price: 740, minimum: 60, description: "A comforting family-style buffet suited to reunions and large gatherings.", menu: [["Mutton Kacchi", "Main Course"], ["Chicken Curry", "Main Course"], ["Mixed Vegetable", "Side"], ["Borhani", "Beverage"], ["Creamy Pudding", "Dessert"]] },
];

async function seedSamples(): Promise<void> {
  const db = await connectDatabase();
  await ensureAppIndexes(db);
  const { categories: categoryCollection, packages: packageCollection, users } = getCollections(db);
  const now = new Date();

  const categoryIds = new Map<string, string>();
  for (const category of categories) {
    await categoryCollection.updateOne(
      { $or: [{ seedKey: category.seedKey }, { slug: category.slug }] },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          seedKey: category.seedKey,
          name: category.name,
          slug: category.slug,
          description: category.description,
          image: category.image,
          isActive: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
    const saved = await categoryCollection.findOne({
      $or: [{ seedKey: category.seedKey }, { slug: category.slug }],
    });
    if (saved?._id) categoryIds.set(category.slug, String(saved._id));
  }

  const manager = await users.findOne({ role: "manager", isActive: { $ne: false } });
  if (!manager) {
    console.log("Sample categories synchronized. Package seeding skipped until a manager account exists.");
    return;
  }

  const managerId = manager._id instanceof ObjectId ? manager._id.toHexString() : String(manager._id);
  const profile = (manager.businessProfile ?? {}) as Record<string, unknown>;
  const managerSnapshot = {
    id: managerId,
    name: String(manager.name ?? "CaterPro Partner"),
    businessName: String(profile.businessName ?? "CaterPro Sample Partner"),
    businessPhone: typeof profile.businessPhone === "string" ? profile.businessPhone : null,
    businessAddress: typeof profile.businessAddress === "string" ? profile.businessAddress : null,
  };

  for (const definition of packageDefinitions) {
    const categoryId = categoryIds.get(definition.category);
    if (!categoryId) continue;
    const category = await categoryCollection.findOne({
      $or: [{ slug: definition.category }, { seedKey: `sample-category-${definition.category.replace("-catering", "")}` }],
    });
    if (!category) continue;

    const menuItems = definition.menu.map(([name, menuCategory], index) => ({
      id: `${definition.seedKey}-menu-${index + 1}`,
      name,
      description: `${name} prepared for the ${definition.name} package.`,
      category: menuCategory,
      image: null,
    }));

    await packageCollection.updateOne(
      { $or: [{ seedKey: definition.seedKey }, { name: definition.name }] },
      {
        $setOnInsert: {
          _id: new ObjectId(),
          seedKey: definition.seedKey,
          managerId,
          manager: managerSnapshot,
          categoryId,
          categoryName: String(category.name),
          categorySlug: String(category.slug),
          name: definition.name,
          description: definition.description,
          image: definition.image,
          images: [definition.image],
          pricePerPerson: definition.price,
          minimumGuests: definition.minimum,
          menuItems,
          additionalInformation: "Sample catering package. Availability and service area should be confirmed before booking.",
          isAvailable: true,
          isActive: true,
          isArchived: false,
          isFeatured: true,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  }
  console.log("Sample categories and packages synchronized without overwriting existing records.");
}

seedSamples()
  .catch((error: unknown) => {
    console.error("Failed to seed sample catering data:", error instanceof Error ? error.name : "UnknownError");
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDatabase();
  });
