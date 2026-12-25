import { config } from 'zod';

// The page may not build code from text (`script-src 'self'`). Zod tries that once to be faster, and
// Firefox reports the try as an error. This has to run before the first schema is made, so it is the
// first import of the page and goes into the same file as the schemas (vite.config.ts).
config({ jitless: true });
