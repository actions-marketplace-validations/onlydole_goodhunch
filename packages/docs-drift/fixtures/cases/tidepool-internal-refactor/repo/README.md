# tidepool

Token bucket rate limiting for Node.js services.

## Requirements

Tidepool 2.x supports Node.js 18 and newer.

## Usage

```ts
import { createLimiter } from "tidepool";

const limiter = createLimiter({ rate: 10, burst: 20 });
if (!limiter.take()) {
  // reject or retry later
}
```
