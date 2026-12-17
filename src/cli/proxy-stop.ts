import { stopProxy } from "../lib/process-control";

export async function stopVerifiedProxy(pid: number): Promise<boolean> {
  try {
    // Graceful drain first; taskkill /F remains the Windows fallback.
    await stopProxy(pid);
    console.log(`✅ Proxy (PID ${pid}) stopped.`);
    return true;
  } catch (err) {
    console.error(`❌ Failed to stop proxy (PID ${pid}).`);
    // Preserve ownership remediation instead of inviting a manual kill that
    // would bypass the refusal.
    const detail = err instanceof Error ? err.message : String(err);
    if (detail) console.error(`   ${detail}`);
    return false;
  }
}
