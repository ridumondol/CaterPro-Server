# CaterPro – Backend Server

## Project Purpose
CaterPro is a Catering Service Management Platform connecting customers with catering businesses. This repository contains the Express.js + TypeScript + MongoDB Atlas REST API, handling package search/filtering, server-side booking pricing, Pay-After-Service SSLCommerz verification, BetterAuth JWT verification, MongoDB analytics aggregations, and the Gemini-powered CaterPro Assistant.

## Live URL
- Backend API URL: `TBD (to be added upon deployment)`
- Frontend Client URL: `TBD (to be added upon deployment)`

## Key Features (Planned)
- BetterAuth JWT + JWKS verification and Role-Based Access Control (`admin`, `manager`, `customer`)
- Catering categories & packages CRUD with embedded menu items
- Server-side package search, filtering, sorting, and pagination
- Pay-After-Service booking workflow with server-calculated totals
- SSLCommerz Sandbox (BDT) payment initiation & server-side validation
- MongoDB aggregation pipelines for Manager and Admin analytics
- Grounded Gemini AI Catering Assistant (`CaterPro Assistant`)

## NPM Packages Used
- `express`, `cors`, `helmet`, `morgan`, `dotenv`
- `mongodb`, `jose`, `zod`, `@google/genai`
- `typescript`, `tsx`, `vitest`, `supertest`

## Local Setup
1. Copy `.env.example` to `.env` and populate credentials.
2. Install dependencies: `npm install`
3. Start development server: `npm run dev`
4. Typecheck & build: `npm run typecheck && npm run build`
