# CaterPro — Server

<p align="center">
  <strong>REST API for the CaterPro catering service management platform</strong><br/>
  Authentication, package management, bookings, event workflows, payments, and platform administration.
</p>

<p align="center">
  <a href="https://caterpro-server.onrender.com">Live API</a> ·
  <a href="https://github.com/ridumondol/CaterPro-Server">Server Repository</a> ·
  <a href="https://github.com/ridumondol/CaterPro-Client">Client Repository</a> ·
  <a href="https://caterpro-client-amber.vercel.app/">Live Website</a>
</p>

---

## Overview

**CaterPro Server** is the backend REST API for CaterPro, a catering service management platform. It provides the business logic and data services used by the client application.

The API supports role-based access for Customers, Catering Managers, and Administrators. It manages catering packages, package menu items, booking requests, event progress, payment records, and platform administration.

## Live Project

| Resource | Link |
|---|---|
| Live API | https://caterpro-server.onrender.com |
| Live Website | https://caterpro-client-amber.vercel.app/ |
| Server GitHub | https://github.com/ridumondol/CaterPro-Server |
| Client GitHub | https://github.com/ridumondol/CaterPro-Client |

## Core Responsibilities & Features

### Authentication & Authorization
- Better Auth integration with MongoDB.
- JWT-based authentication for protected API requests.
- Role-based authorization for Admin, Catering Manager, and Customer.
- Protected routes and resource-level access checks.
- Secure session and identity validation.

### Catering Package Management
- Create, read, update, and delete catering packages.
- Store package pricing, category, images, minimum guest count, and details.
- Store menu items as part of their associated package.
- Support package visibility and ownership rules.
- Preserve historical booking information when packages change.

### Booking & Event Management
- Create booking requests using package and event information.
- Calculate booking totals on the server using the stored package price and guest count.
- Allow managers to accept or reject eligible requests.
- Track event progress through Confirmed, Preparation, In Progress, and Completed.
- Enforce customer and manager ownership restrictions.

### Payment Processing
- SSLCommerz payment gateway integration.
- Pay-after-service-completion workflow.
- Server-side payment validation before changing payment status.
- Transaction records and unique transaction identifiers.
- Protection against invalid or duplicate payment processing.
- Payment statuses such as Pending, Paid, Failed, and Refunded.

### AI Assistant
- Backend integration for the CaterPro Assistant.
- Keeps AI provider credentials on the server.
- Supports package-related and event-planning assistance using platform data.

### Administration & Analytics
- Admin operations for users, managers, categories, packages, bookings, and transactions.
- Dashboard statistics and booking/revenue analytics.
- MongoDB aggregation for reporting and operational insights.

## Technology Stack

| Area | Technologies |
|---|---|
| Runtime | Node.js |
| Backend Framework | Express.js |
| Language | TypeScript |
| Database | MongoDB |
| Authentication | Better Auth, JWT |
| Validation | Zod |
| Payment Gateway | SSLCommerz |
| AI Integration | Google Gemini |
| Email Delivery | Resend |

## Getting Started

### Prerequisites
- Node.js (use the version supported by the project)
- npm
- MongoDB database (local MongoDB or MongoDB Atlas)

### 1. Clone the repository

```bash
git clone https://github.com/ridumondol/CaterPro-Server.git
cd CaterPro-Server
```

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

Create a `.env` file in the server project root. Configure the variables required by the application and deployment environment.

The production configuration includes the following settings:

```env
NODE_ENV=development
PORT=5000

MONGODB_URI=your_mongodb_connection_string
MONGODB_DB_NAME=caterpro

BETTER_AUTH_URL=http://localhost:3000
```

Configure the remaining authentication, CORS/client origin, SSLCommerz, Gemini, and Resend settings using the exact variable names expected by the source code and deployment configuration.

**Security notes**
- Never commit `.env` files or expose secret values in documentation.
- Never expose MongoDB credentials, Better Auth secrets, SSLCommerz private credentials, Gemini API keys, or Resend API keys.
- Use separate credentials for development and production.
- Set the production database name and allowed client origin correctly in the hosting environment.

### 4. Run the development server

Check `package.json` for the available scripts. The development command is commonly:

```bash
npm run dev
```

The local API is expected to run on the port configured in your environment.

### 5. Build for production

```bash
npm run build
```

Use the production start script defined in `package.json` to run the compiled server.

## API & Health Check

The deployed API is available at:

https://caterpro-server.onrender.com

If a health endpoint is configured in the current deployment, use the route defined by the server implementation to verify service availability.

## Environment & Deployment

The backend is deployed on **Render**.

Live API: https://caterpro-server.onrender.com

For a new deployment:
1. Connect the server repository to Render.
2. Configure the Node.js build and start commands from the project configuration.
3. Add all required environment variables through the Render dashboard.
4. Configure MongoDB Atlas connectivity and the production database name.
5. Set the trusted Better Auth URL and allowed client origin.
6. Configure payment, AI, and email provider credentials.
7. Deploy and verify health, authentication, protected endpoints, booking workflows, and payment verification.

## Security Principles

- Validate incoming data on the backend.
- Enforce authentication and role permissions in middleware.
- Verify resource ownership before returning or changing private data.
- Calculate booking totals from trusted database values.
- Allow payment only when the booking is Completed.
- Update payment status only after successful server-side gateway verification.
- Prevent duplicate successful payments for the same booking.
- Keep secrets in environment variables and hosting-provider secret settings.

## Related Project

This API powers the CaterPro frontend:

- **Client repository:** https://github.com/ridumondol/CaterPro-Client
- **Live website:** https://caterpro-client-amber.vercel.app/

## Author

**Ridoy Mondol**

- GitHub: https://github.com/ridumondol

---

<p align="center">Built to support reliable catering operations and event management.</p>

