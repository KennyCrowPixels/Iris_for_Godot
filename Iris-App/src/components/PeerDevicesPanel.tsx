import { useState } from "react";
import type { PairedDevice, PeerHeartbeatCard, PeerPolicySettings, PeerTrustMode } from "../lib/peerDevices";
import { normalizePeerBaseUrl, validatePairedDeviceDraft, formatPeerStatusLabel } from "../lib/peerDevices";

export interface PeerDevicesPanelProps {
  devices: PairedDevice[];
  cards: Record<string, PeerHeartbeatCard>;
  policy: PeerPolicySettings;
  busyDeviceId?: string | null;
  onTogglePolicy: (field: keyof PeerPolicySettings) => void;
  onAddDevice: (device: { displayName: string; baseUrl: string; trustMode: PeerTrustMode; token?: string }) => Promise<void> | void;
  onRemoveDevice: (deviceId: string) => void;
  onToggleEnabled: (deviceId: string, enabled: boolean) => void;
  onChangeTrustMode: (deviceId: string, mode: PeerTrustMode) => void;
  onTestDevice: (deviceId: string) => void;
  /** MAC-W3A: Optional discovered peers for LAN prefill. */
  discoveredPeers?: Array<{ displayName: string; baseUrl: string; hostIp: string; port: number; apiVersion: string }>;
  /** MAC-W3A: Trigger a network scan for nearby Iris devices. */
  onScanLan?: () => void;
  /** MAC-W3A: Whether a LAN scan is currently in progress. */
  isScanningLan?: boolean;
}

export function PeerDevicesPanel({
  devices,
  cards,
  policy,
  busyDeviceId,
  onTogglePolicy,
  onAddDevice,
  onRemoveDevice,
  onToggleEnabled,
  onChangeTrustMode,
  onTestDevice,
  discoveredPeers = [],
  onScanLan,
  isScanningLan = false
}: PeerDevicesPanelProps) {
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftUrl, setDraftUrl] = useState("");
  const [draftToken, setDraftToken] = useState("");
  const [draftTrustMode, setDraftTrustMode] = useState<PeerTrustMode>("read_only");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();

    // When editing, only validate name and URL; token is optional.
    if (editingDeviceId) {
      if (!draftName.trim()) {
        setValidationError("Display Name is required.");
        return;
      }
      if (!draftUrl.trim()) {
        setValidationError("Base URL is required.");
        return;
      }
    } else {
      const error = validatePairedDeviceDraft({
        displayName: draftName,
        baseUrl: draftUrl,
        token: draftToken || undefined
      });

      if (error) {
        setValidationError(error);
        return;
      }
    }

    setValidationError(null);
    setIsSubmitting(true);
    try {
      // If editing, pass the existing device ID so backend can update in place.
      await onAddDevice({
        displayName: draftName.trim(),
        baseUrl: normalizePeerBaseUrl(draftUrl),
        trustMode: draftTrustMode,
        token: draftToken.trim() || undefined,
        ...(editingDeviceId ? { id: editingDeviceId } : {})
      });

      // Reset and close only after the save succeeds.
      setDraftName("");
      setDraftUrl("");
      setDraftToken("");
      setDraftTrustMode("read_only");
      setValidationError(null);
      setShowAddForm(false);
      setEditingDeviceId(null);
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  }

  function handleEdit(device: PairedDevice) {
    setDraftName(device.displayName);
    setDraftUrl(device.baseUrl);
    setDraftToken(""); // Don't load existing token for security.
    setDraftTrustMode(device.trustMode);
    setEditingDeviceId(device.id);
    setShowAddForm(true);
    setValidationError(null);
  }

  function handlePairFromDiscovery(peer: { displayName: string; baseUrl: string }) {
    setDraftName(peer.displayName);
    setDraftUrl(peer.baseUrl);
    setDraftToken("");
    setDraftTrustMode("read_only");
    setEditingDeviceId(null);
    setShowAddForm(true);
    setValidationError(null);
  }

  function handleCancel() {
    setShowAddForm(false);
    setEditingDeviceId(null);
    setDraftName("");
    setDraftUrl("");
    setDraftToken("");
    setDraftTrustMode("read_only");
    setValidationError(null);
  }

  return (
    <div className="peer-devices-panel">
      {/* Policy toggles */}
      <section className="peer-devices-policy">
        <h3>Peer Policies</h3>
        <label className="peer-devices-toggle-row">
          <input
            type="checkbox"
            checked={policy.localUserPriority}
            onChange={() => onTogglePolicy("localUserPriority")}
          />
          <span className="peer-devices-label">Local-User Priority</span>
          <span className="peer-devices-hint">Protects active local sessions from incoming peer turns</span>
        </label>

        <label className="peer-devices-toggle-row">
          <input
            type="checkbox"
            checked={policy.dndMode}
            onChange={() => onTogglePolicy("dndMode")}
          />
          <span className="peer-devices-label">Do Not Disturb</span>
          <span className="peer-devices-hint">Suppress all peer notifications and requests temporarily</span>
        </label>
      </section>

      {/* Paired devices list */}
      <section className="peer-devices-list">
        <div className="peer-devices-header">
          <h3>Paired Iris Devices</h3>
          <button
            type="button"
            className="peer-devices-btn peer-devices-btn-add"
            onClick={() => {
              setValidationError(null);
              setShowAddForm(!showAddForm);
              if (showAddForm) {
                // Reset form when closing
                handleCancel();
              }
            }}
          >
            {showAddForm ? "Cancel" : "+ Add Device"}
          </button>
        </div>

        {/* MAC-W3A: Nearby LAN discovery section */}
        {onScanLan && (
          <section className="peer-devices-lan-discovery">
            <h4>Nearby on LAN</h4>
            <button
              type="button"
              className="peer-devices-btn peer-devices-btn-scan"
              onClick={onScanLan}
              disabled={isScanningLan || isSubmitting}
            >
              {isScanningLan ? "Scanning..." : "Scan Network"}
            </button>
            {discoveredPeers.length > 0 && (
              <ul className="peer-devices-discovered-list">
                {discoveredPeers.map((peer, idx) => (
                  <li key={`${peer.hostIp}:${peer.port}-${idx}`} className="peer-devices-discovered-item">
                    <div className="peer-devices-discovered-info">
                      <strong>{peer.displayName}</strong>
                      <span className="peer-devices-url">{peer.baseUrl}</span>
                      <span className="peer-devices-hint">{peer.apiVersion} · {peer.hostIp}:{peer.port}</span>
                    </div>
                    <button
                      type="button"
                      className="peer-devices-btn peer-devices-btn-pair"
                      onClick={() => handlePairFromDiscovery(peer)}
                      disabled={isSubmitting}
                    >
                      Pair
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {/* Add device form */}
        {showAddForm && (
          <form className="peer-devices-form" onSubmit={(e) => void handleSubmit(e)}>
            <label>
              Display Name
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                placeholder="My Second Iris"
              />
            </label>

            <label>
              LAN URL (e.g., http://192.168.1.50:1435)
              <input
                type="text"
                value={draftUrl}
                onChange={(e) => setDraftUrl(e.target.value)}
                placeholder="http://192.168.1.50:1435"
              />
            </label>

            <label>
              Bearer Token / PIN {editingDeviceId ? "(optional when editing)" : "(optional)"}
              <input
                type="password"
                value={draftToken}
                onChange={(e) => setDraftToken(e.target.value)}
                placeholder="••••••••"
              />
            </label>

            <label>
              Trust Mode
              <select
                value={draftTrustMode}
                onChange={(e) => setDraftTrustMode(e.target.value as PeerTrustMode)}
              >
                <option value="read_only">Read Only</option>
                <option value="ask_locally">Ask Locally</option>
                <option value="delegated_autopilot">Delegated Autopilot</option>
              </select>
            </label>

            {validationError && (
              <div className="peer-devices-error">{validationError}</div>
            )}

            <button
              type="submit"
              className="peer-devices-btn peer-devices-btn-primary"
              disabled={isSubmitting}
            >
              {isSubmitting ? "Saving..." : editingDeviceId ? "Update Device" : "Save Device"}
            </button>
          </form>
        )}

        {/* Device list */}
        {devices.length === 0 ? (
          <p className="peer-devices-empty">No paired devices yet. Click "+ Add Device" to connect another Iris.</p>
        ) : (
          <ul className="peer-devices-items">
            {devices.map((device) => {
              const card = cards[device.id] ?? null;
              const statusLabel = formatPeerStatusLabel(card);
              const isBusy = busyDeviceId === device.id;

              return (
                <li key={device.id} className="peer-devices-item">
                  <div className="peer-devices-status-dot" data-online={card?.online ? "true" : "false"} />

                  <div className="peer-devices-info">
                    <strong>{device.displayName}</strong>
                    <span className="peer-devices-url">{device.baseUrl}</span>
                    <span className="peer-devices-status">{statusLabel}</span>
                  </div>

                  <div className="peer-devices-controls">
                    <select
                      value={device.trustMode}
                      onChange={(e) => onChangeTrustMode(device.id, e.target.value as PeerTrustMode)}
                      disabled={!device.enabled || isBusy}
                    >
                      <option value="read_only">Read Only</option>
                      <option value="ask_locally">Ask Locally</option>
                      <option value="delegated_autopilot">Delegated Autopilot</option>
                    </select>

                    <label className="peer-devices-enable-toggle">
                      <input
                        type="checkbox"
                        checked={device.enabled}
                        onChange={(e) => onToggleEnabled(device.id, e.target.checked)}
                        disabled={isBusy}
                      />
                      Enabled
                    </label>

                    {/* MAC-W3A: Edit button */}
                    <button
                      type="button"
                      className="peer-devices-btn peer-devices-btn-edit"
                      onClick={() => handleEdit(device)}
                      disabled={isBusy}
                    >
                      Edit
                    </button>

                    <button
                      type="button"
                      className="peer-devices-btn peer-devices-btn-test"
                      onClick={() => onTestDevice(device.id)}
                      disabled={isBusy || !device.enabled}
                    >
                      Test
                    </button>

                    <button
                      type="button"
                      className="peer-devices-btn peer-devices-btn-remove"
                      onClick={() => onRemoveDevice(device.id)}
                      disabled={isBusy}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
