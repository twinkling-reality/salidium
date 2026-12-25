import { test } from './fixtures.ts';
import { openings } from './firefox-open.ts';

test.use({ trace: 'off', video: 'off', screenshot: 'off' });
openings('quiet', ['token', 'plain'], 60);
