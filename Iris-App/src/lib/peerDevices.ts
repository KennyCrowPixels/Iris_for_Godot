export type PeerTrustMode = "read_only" | "ask_locally" | "delegated_autopilot";

export interface PairedDevice {
  id: string;
  displayName: string;
  baseUrl: string;
  trustMode: PeerTrustMode;
  enabled: boolean;
  defaultRoleIds: string[];
}

export interface PeerHeartbeatCard {
  deviceId: string;
  displayName: string;
  online: boolean;
  state: "idle" | "busy" | "working";
  busyWithLocalUser: boolean;
  activeModel?: string;
  activeRoles?: string[];
}

export interface PeerPolicySettings {
  localUserPriority: boolean;
  dndMode: boolean;
}

/**
 * Normalize a peer base URL: trim whitespace, strip trailing slashes, ensure http:// or https:// prefix.
 * Returns "" if blank after trimming.
 */
export function normalizePeerBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  
  let url = trimmed;
  // Ensure protocol prefix
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    url = "http://" + url;
  }
  
  // Strip trailing slashes
  while (url.endsWith("/")) {
    url = url.slice(0, -1);
  }
  
  return url;
}

/**
 * Validate a draft for adding/editing a paired device.
 * Returns an inline error message or null if valid.
 */
export function validatePairedDeviceDraft(draft: { displayName: string; baseUrl: string; token?: string }): string | null {
  const name = draft.displayName.trim();
  const url = normalizePeerBaseUrl(draft.baseUrl);
  
  if (!name) return "Display Name is required.";
  if (name.length < 2) return "Display Name must be at least 2 characters.";
  if (!draft.baseUrl.trim()) return "Base URL is required.";
  if (!/^https?:\/\/.+/i.test(url)) return "Invalid URL format — must start with http:// or https://";
  
  // Token/PIN is optional but should not contain whitespace
  if (draft.token && /\s/.test(draft.token)) {
    return "Bearer token cannot contain spaces.";
  }
  
  return null;
}

/**
 * Format a human-readable status label from a heartbeat card.
 */
export function formatPeerStatusLabel(card?: PeerHeartbeatCard | null): string {
  if (!card) return "Unknown";
  if (!card.online) return "Offline";
  if (card.busyWithLocalUser) return "Busy (local user)";
  
  switch (card.state) {
    case "busy":
      return "Working";
    case "working":
      return "Working";
    case "idle":
      return "Online · Ready";
    default:
      return "Online";
  }
}

/**
 * Sort paired devices: online first, then enabled, then alphabetical by displayName.
 */
export function sortPairedDevices(devices: PairedDevice[], cards: Record<string, PeerHeartbeatCard>): PairedDevice[] {
  const withStatus = devices.map(d => ({
    device: d,
    card: cards[d.id] ?? null,
    online: cards[d.id]?.online === true,
    enabled: d.enabled
  }));
  
  return withStatus.sort((a, b) => {
    // Online first
    if (a.online !== b.online) return a.online ? -1 : 1;
    
    // Then by enabled status
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    
    // Then alphabetical
    return a.device.displayName.localeCompare(b.device.displayName);
  }).map(x => x.device);
}