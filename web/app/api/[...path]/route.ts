import { handle } from "../../../lib/router";

export const runtime = "nodejs";
// T3 `invoke` waits up to 35 s for the contract's upstream call (30 s egress cap).
export const maxDuration = 60;
export const dynamic = "force-dynamic";

export const GET = handle;
export const POST = handle;
