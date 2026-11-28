# SpendWise API

Standalone Express and MongoDB API for SpendWise.

## Local Development

1. Install Node.js 22 or later and MongoDB.
2. Copy `.env.example` to `.env` and set both JWT secrets to random values at least 32 characters long.
3. Install dependencies and start the API:

```sh
npm ci
npm run dev
```

The API listens on `http://localhost:4000`; health is available at `/api/v1/health`.

## Optional Transaction Archive

To enable the Settings page's verified transaction archive:

1. Enable the Google Sheets API in a Google Cloud project and configure the OAuth consent screen.
2. Create a Web application OAuth client. Add `http://localhost:4000/api/v1/transaction-archive/google/callback` as an authorized redirect URI for local development. Use the exact deployed API callback URL in production.
3. Set `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and `GOOGLE_OAUTH_REDIRECT_URI` in the backend environment.
4. Generate a dedicated 32-byte archive encryption key, for example with `openssl rand -base64 32`, and set it as `ARCHIVE_TOKEN_ENCRYPTION_KEY`. Keep this secret stable and backed up; changing it makes stored Google refresh tokens unreadable.
5. Sign into SpendWise, open Settings, and connect the Google account that should own that user's archive.

Each SpendWise user creates and owns a separate spreadsheet. Archive batches contain at most 100 eligible transactions. The backend verifies every row by reading it back before it removes source transaction and activity-log rows. If Google is unavailable, the response does not match, or a source row changed during backup, the MongoDB source rows are retained. Compact account/month/category totals remain in MongoDB; historical transaction and activity details are fetched from the connected user's Sheet. Keep access to the connected Google account and do not delete or rename its `Transactions` tab. Local and test environments can run without these optional settings; archive actions remain disabled until configuration is complete.

## Deploy On Render

Create a new Web Service from this repository and use `render.yaml` as the Blueprint configuration. The Dockerfile is at the repository root, and the Docker build context is `.`. If configuring the service manually, set the Dockerfile path to `./Dockerfile` and the Docker context directory to `.`; do not set a nested `Backend` root directory. Set these environment variables in Render:

- `MONGODB_URI`: MongoDB connection string. Use a replica set because transaction endpoints require MongoDB transactions.
- `CORS_ORIGIN`: Comma-separated frontend origin(s), without a trailing slash.
- `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`: Google Web OAuth client settings for the transaction archive.
- `ARCHIVE_TOKEN_ENCRYPTION_KEY`: Dedicated base64-encoded 32-byte key used to encrypt each user's Google refresh token at rest.

Render generates the JWT secrets from the Blueprint configuration. The Dockerfile builds and starts the API and configures `/api/v1/health` as its container health check.

## Scripts

- `npm run dev`: Start the development server.
- `npm run build`: Compile TypeScript into `dist/`.
- `npm start`: Start the compiled production server.
- `npm test`: Run backend tests.
- `npm run lint`: Type-check the backend.

Do not commit `.env`; use the deployment platform's secret environment-variable store.