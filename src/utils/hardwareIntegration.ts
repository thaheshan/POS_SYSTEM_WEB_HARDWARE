import { useEffect, useRef } from "react";
import api from "@/api/axiosInstance";
import { formatESCPosTextStream, printThermalHTMLReceipt } from "./thermalReceiptTemplate";
import { logActivity } from "./activityLogger";

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * FUTURA HARDWARE POS — PERIPHERAL HARDWARE INTEGRATION UTILITY
 * Hardware Peripherals: Thermal Receipt Printer, Barcode Scanner, Cash Drawer
 * ─────────────────────────────────────────────────────────────────────────────
 */

export interface HardwarePrintReceiptPayload {
  storeName?: string;
  storeAddress?: string;
  storePhone?: string;
  invoiceNo: string;
  date: string;
  cashier: string;
  customerName?: string;
  customerPhone?: string;
  customerType?: string;
  paymentMethod: string;
  items: {
    name: string;
    qty: number;
    price: number;
    lineTotal: number;
    warehouseName?: string;
    discountAmount?: number;
    discountPercentage?: number;
    originalPrice?: number;
  }[];
  subtotal: number;
  discount: number;
  total: number;
  amountTendered: number;
  change: number;
  creditLeftover?: number;
  totalOutstandingCredit?: number;
  notes?: string;
  openDrawer?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Print Agent URL — configurable per till PC
// Set in POS Settings → Hardware → Print Agent URL
// Stored in localStorage key: "pos_print_agent_url"
// Default: http://localhost:9100  (works when POS is opened ON the till PC)
// Remote devices (tablets/phones on LAN): set to http://<TILL_PC_IP>:9100
// ─────────────────────────────────────────────────────────────────────────────
function getAgentUrl(): string {
  if (typeof window === "undefined") return "http://localhost:9100";
  const saved = localStorage.getItem("pos_print_agent_url");
  return saved && saved.startsWith("http") ? saved.replace(/\/$/, "") : "http://localhost:9100";
}

export function getConfiguredAgentUrl(): string { return getAgentUrl(); }
export function setConfiguredAgentUrl(url: string): void {
  if (typeof window !== "undefined") localStorage.setItem("pos_print_agent_url", url);
}

/**
 * ESC/POS Command Constants for Thermal Printer & Cash Drawer Kick
 */
export const ESC_POS_COMMANDS = {
  INIT: [0x1b, 0x40], // Initialize printer
  ALIGN_CENTER: [0x1b, 0x61, 0x01],
  ALIGN_LEFT: [0x1b, 0x61, 0x00],
  ALIGN_RIGHT: [0x1b, 0x61, 0x02],
  BOLD_ON: [0x1b, 0x45, 0x01],
  BOLD_OFF: [0x1b, 0x45, 0x00],
  DOUBLE_HEIGHT_ON: [0x1d, 0x21, 0x10],
  DOUBLE_HEIGHT_OFF: [0x1d, 0x21, 0x00],
  PAPER_CUT: [0x1d, 0x56, 0x41, 0x00], // Full cut
  // Cash Drawer Kick Command: ESC p m t1 t2 (Pin 2, 100ms pulse)
  CASH_DRAWER_KICK_PIN2: [0x1b, 0x70, 0x00, 0x19, 0xfa],
  // Cash Drawer Kick Command: ESC p m t1 t2 (Pin 5, 100ms pulse)
  CASH_DRAWER_KICK_PIN5: [0x1b, 0x70, 0x01, 0x19, 0xfa],
};

/**
 * 1. Open Cash Drawer Utility
 * Sends raw ESC/POS kick command to physical printer port (RJ11/RJ12 cable)
 * and records the event in the system Activity Log audit trail.
 */
export async function openCashDrawer(source?: string): Promise<{ success: boolean; message: string }> {
  console.log(`[Hardware Integration] 💰 Cash drawer kick triggered (${source || "Manual Action"})...`);

  // Fire-and-forget activity audit logging
  logActivity({
    action: "OPEN_CASH_DRAWER",
    details: `Cash drawer opened (${source || "Manual Action"})`,
    endpoint: "/hardware/open-drawer",
    httpMethod: "POST",
  }).catch(() => {});

  // Primary Path: Contact the local/LAN Print Agent running on the till PC directly from the browser.
  // This MUST run first because a cloud backend (Railway) cannot reach a shop's local USB printer or localhost:9100.
  const agentUrl = getAgentUrl();
  let agentError = "";
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 3000);
    const agentRes = await fetch(`${agentUrl}/drawer-kick`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: ESC_POS_COMMANDS.CASH_DRAWER_KICK_PIN2 }),
      signal: ctrl.signal,
    });
    clearTimeout(tid);

    const data = await agentRes.json().catch(() => ({}));
    if (agentRes.ok && data?.success !== false) {
      console.log(`[Hardware Integration] ✅ Cash drawer kick sent via Print Agent (${agentUrl}) [HTTP ${agentRes.status}]:`, data);
      return {
        success: true,
        message: data?.detail?.printer
          ? `Cash drawer opened via ${data.detail.printer}.`
          : `Cash drawer opened via print agent (${agentUrl}).`,
      };
    } else {
      agentError = data?.message || `Agent returned HTTP ${agentRes.status}`;
      console.warn(`[Hardware Integration] ❌ Print Agent at ${agentUrl} reported error:`, agentError);
      return {
        success: false,
        message: `Printer error: ${agentError}`,
      };
    }
  } catch (err: any) {
    agentError = err?.name === "AbortError" ? "Connection timed out" : (err?.message || "Agent unreachable");
    console.warn(`[Hardware Integration] Print Agent unreachable at ${agentUrl} (${agentError}), trying Backend API fallback...`);
  }

  // Fallback Path: Try Backend API (only works if backend is running on the till PC or has a reachable print_agent_url)
  try {
    const apiRes = await api.post("/hardware/open-drawer");
    const resData = apiRes.data?.data || apiRes.data;
    if ((apiRes.status === 200 || apiRes.status === 201) && resData?.success === true) {
      console.log(`[Hardware Integration] ✅ Cash drawer kick sent via Backend API [HTTP ${apiRes.status}]:`, resData);
      return {
        success: true,
        message: resData.message || "Cash drawer opened via backend API.",
      };
    }
    const apiMsg = resData?.message || "No local printer reachable from backend server.";
    console.warn(`[Hardware Integration] Backend API could not open drawer:`, apiMsg);
  } catch (err: any) {
    console.warn("[Hardware Integration] Backend hardware endpoint failed:", err?.message || err);
  }

  // Both paths failed — report honest failure so cashier/owner knows the drawer was NOT kicked
  console.warn(`[Hardware Integration] ❌ Cash drawer NOT opened.`);
  return {
    success: false,
    message: `Print agent not reachable at ${agentUrl}. Start START_AGENT.bat on the till PC (or set its IP in Settings → Printing).`,
  };
}

/**
 * 2. Print Thermal ESC/POS Receipt
 * Sends raw payload to thermal printer via Local Agent, API Socket, or 80mm Thermal Receipt Template Window
 */
export async function printThermalReceipt(
  payload: HardwarePrintReceiptPayload
): Promise<{ success: boolean; message: string }> {
  const rawTextStream = formatESCPosTextStream(payload, 48);

  // Attempt 1: Send to configured Print Agent (3s timeout; ERR_CONNECTION_REFUSED fails immediately when offline)
  const agentUrl = getAgentUrl();
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 3000);
    const agentRes = await fetch(`${agentUrl}/print`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, escposText: rawTextStream }),
      signal: controller.signal,
    });
    clearTimeout(timeoutId);

    if (agentRes.ok) {
      return { success: true, message: "Thermal receipt printed via local print agent." };
    }
  } catch (err) {
    // Local agent offline — proceed to thermal window immediately
  }

  // Attempt 2: Dedicated 80mm/58mm Thermal Print Template Window
  printThermalHTMLReceipt(payload);

  return {
    success: true,
    message: "Thermal receipt window launched for 80mm/58mm roll printing.",
  };
}

/**
 * 3. Barcode Scanner Keyboard-Emulation (HID) Listener Hook
 * Automatically captures barcode scanner keystrokes in real time
 */
export function useBarcodeScanner({
  onScan,
  enabled = true,
  minCharLength = 2,
  maxDelayMs = 100,
}: {
  onScan: (barcode: string) => void;
  enabled?: boolean;
  minCharLength?: number;
  maxDelayMs?: number;
}) {
  const bufferRef = useRef<string>("");
  const lastTimeRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;

      // Ignore scans if user is typing in regular text input/textarea (except if it's barcode search)
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        const inputElem = target as HTMLInputElement;
        if (inputElem.type === "password" || inputElem.name === "notes") {
          return;
        }
      }

      const now = Date.now();
      const timeDiff = now - lastTimeRef.current;
      lastTimeRef.current = now;

      // If gap between key presses > maxDelayMs, reset buffer (user is typing manually)
      if (timeDiff > maxDelayMs) {
        bufferRef.current = "";
      }

      if (e.key === "Enter") {
        const barcode = bufferRef.current.trim();
        if (barcode.length >= minCharLength) {
          console.log("[Hardware Barcode Scanner] Scanned code:", barcode);
          onScan(barcode);
          e.preventDefault();
        }
        bufferRef.current = "";
      } else if (e.key.length === 1) {
        bufferRef.current += e.key;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [enabled, minCharLength, maxDelayMs, onScan]);
}
