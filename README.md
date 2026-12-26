# The Clip Board

Leaderboard for clippers. Static pages plus one Vercel function (`api/index.js`) and a Postgres database. Tables are created on the first visit.

- `/` board, sign up, send in videos
- `/admin` approve videos, see payouts, reset passwords

## Put it online

1. Import this repository in Vercel.
2. In the project's Storage tab, add a Postgres database (Neon) and connect it. It must provide `DATABASE_URL` or `POSTGRES_URL`.
3. In Settings, Environment Variables, add `ADMIN_PASSWORD` (long and unique).
4. Redeploy so both take effect.

Money rules are at the top of `api/index.js`.
