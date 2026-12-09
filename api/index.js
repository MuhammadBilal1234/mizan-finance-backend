// Vercel Node.js serverless entry: reuses the compiled Express app (built by `npm run build`).
import { createApp } from '../dist/app.js';

export default createApp();
