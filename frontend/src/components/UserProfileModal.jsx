import React, { useState } from "react";
import {
  X,
  User,
  ShieldCheck,
  ShieldAlert,
  KeyRound,
  CheckCircle2,
  AlertTriangle,
  Database,
  Calendar,
} from "lucide-react";
import GlowCard from "./GlowCard.jsx";
import { apiFetch } from "../api.js";

export default function UserProfileModal({ user, onClose, onUserUpdated }) {
  const [displayName, setDisplayName] = useState(user?.display_name || "");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileMsg, setProfileMsg] = useState("");
  const [profileErr, setProfileErr] = useState("");

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState("");
  const [passwordErr, setPasswordErr] = useState("");

  const [verifyingEmail, setVerifyingEmail] = useState(false);
  const [verificationCode, setVerificationCode] = useState("");
  const [verificationPending, setVerificationPending] = useState(false);
  const [emailMsg, setEmailMsg] = useState("");
  const [emailErr, setEmailErr] = useState("");

  const handleUpdateProfile = async (e) => {
    e.preventDefault();
    setProfileMsg("");
    setProfileErr("");
    if (!displayName.trim()) {
      setProfileErr("Display name cannot be empty.");
      return;
    }
    setSavingProfile(true);
    try {
      const res = await apiFetch("/api/auth/profile", {
        method: "PUT",
        body: { displayName: displayName.trim() },
      });
      setProfileMsg("Display name updated successfully.");
      if (onUserUpdated && res.user) onUserUpdated(res.user);
    } catch (err) {
      setProfileErr(err.message || "Failed to update profile.");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setPasswordMsg("");
    setPasswordErr("");
    if (!currentPassword) {
      setPasswordErr("Please enter your current password.");
      return;
    }
    if (newPassword.length < 8) {
      setPasswordErr("New password must be at least 8 characters long.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordErr("New passwords do not match.");
      return;
    }
    setSavingPassword(true);
    try {
      const res = await apiFetch("/api/auth/change-password", {
        method: "POST",
        body: { currentPassword, newPassword },
      });
      setPasswordMsg(res.message || "Password updated successfully.");
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
    } catch (err) {
      setPasswordErr(err.message || "Failed to change password.");
    } finally {
      setSavingPassword(false);
    }
  };

  const handleRequestVerification = async () => {
    setEmailMsg("");
    setEmailErr("");
    setVerifyingEmail(true);
    try {
      const res = await apiFetch("/api/auth/verify-email/request", { method: "POST" });
      setVerificationPending(true);
      if (res.verificationCode) {
        setVerificationCode(res.verificationCode);
        setEmailMsg(`Verification code issued: ${res.verificationCode}. Click Confirm to verify.`);
      }
    } catch (err) {
      setEmailErr(err.message || "Failed to request verification.");
    } finally {
      setVerifyingEmail(false);
    }
  };

  const handleConfirmVerification = async () => {
    setEmailMsg("");
    setEmailErr("");
    if (!verificationCode.trim()) {
      setEmailErr("Please enter the verification code.");
      return;
    }
    setVerifyingEmail(true);
    try {
      const res = await apiFetch("/api/auth/verify-email/confirm", {
        method: "POST",
        body: { code: verificationCode.trim() },
      });
      setEmailMsg(res.message || "Email successfully verified!");
      setVerificationPending(false);
      if (onUserUpdated && res.user) onUserUpdated(res.user);
    } catch (err) {
      setEmailErr(err.message || "Verification failed.");
    } finally {
      setVerifyingEmail(false);
    }
  };

  React.useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
    >
      <div className="w-full max-w-xl" onClick={(e) => e.stopPropagation()}>
        <GlowCard className="p-6" glow glowColor="rgba(59, 130, 246, 0.2)">
          <div className="flex items-center justify-between border-b border-[#525252]/40 pb-4">
            <div className="flex items-center gap-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#525252]/60 bg-[#000000]/60 text-white shadow-[0_0_15px_rgba(59,130,246,0.2)]">
                <User className="h-5 w-5 text-[#3B82F6]" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">Operator Profile &amp; Account</h3>
                <p className="text-xs text-[#A3A3A3]">Manage credentials, identity and persistent data settings.</p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl p-1.5 text-[#A3A3A3] transition hover:bg-[#525252]/30 hover:text-white"
            >
              <X className="h-5 w-5" />
            </button>
          </div>

          <div className="mt-5 space-y-6 max-h-[70vh] overflow-y-auto pr-1">
            {/* Account Details & Email Verification */}
            <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/40 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">Account ID</p>
                  <p className="font-mono text-xs text-white">{user?.id}</p>
                </div>
                <div className="flex items-center gap-1.5">
                  {user?.email_verified ? (
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[#10B981]/50 bg-[#10B981]/15 px-2.5 py-0.5 text-xs font-semibold text-[#6EE7B7]">
                      <ShieldCheck className="h-3.5 w-3.5" />
                      Email Verified
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-lg border border-[#F59E0B]/50 bg-[#F59E0B]/15 px-2.5 py-0.5 text-xs font-semibold text-[#FCD34D]">
                      <ShieldAlert className="h-3.5 w-3.5" />
                      Unverified
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div>
                  <p className="text-[10px] font-semibold uppercase tracking-wider text-[#A3A3A3]">Email Address</p>
                  <p className="text-xs font-medium text-white">{user?.email}</p>
                </div>
                <div className="flex items-center gap-1 text-[11px] text-[#A3A3A3]">
                  <Calendar className="h-3 w-3" />
                  <span>Joined {user?.created_at ? new Date(user.created_at).toLocaleDateString() : "Recently"}</span>
                </div>
              </div>

              {/* Email Verification Section */}
              {!user?.email_verified && (
                <div className="border-t border-[#525252]/40 pt-3 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <p className="text-xs text-[#A3A3A3]">Verify your email address for account validation.</p>
                    {!verificationPending ? (
                      <button
                        type="button"
                        disabled={verifyingEmail}
                        onClick={handleRequestVerification}
                        className="btn-primary px-3 py-1 text-xs font-semibold"
                      >
                        {verifyingEmail ? "Requesting..." : "Verify Email"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={verifyingEmail}
                        onClick={handleConfirmVerification}
                        className="btn-success px-3 py-1 text-xs font-semibold"
                      >
                        {verifyingEmail ? "Confirming..." : "Confirm Code"}
                      </button>
                    )}
                  </div>
                  {verificationPending && (
                    <div className="flex items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={verificationCode}
                        onChange={(e) => setVerificationCode(e.target.value)}
                        placeholder="6-digit verification code"
                        className="flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3 py-1.5 font-mono text-xs text-white outline-none focus:border-[#3B82F6]"
                      />
                    </div>
                  )}
                  {emailMsg && (
                    <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-200">
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      <span>{emailMsg}</span>
                    </div>
                  )}
                  {emailErr && (
                    <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>{emailErr}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Display Name Edit */}
            <form onSubmit={handleUpdateProfile} className="space-y-3">
              <label className="block text-xs font-semibold uppercase tracking-wider text-[#A3A3A3]">
                Display Name
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  className="flex-1 rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2 text-xs text-white outline-none focus:border-[#3B82F6]"
                />
                <button
                  type="submit"
                  disabled={savingProfile}
                  className="btn-primary px-4 py-2 text-xs font-semibold"
                >
                  {savingProfile ? "Saving..." : "Save Name"}
                </button>
              </div>
              {profileMsg && (
                <p className="text-xs text-emerald-300">{profileMsg}</p>
              )}
              {profileErr && (
                <p className="text-xs text-rose-300">{profileErr}</p>
              )}
            </form>

            {/* Change Password */}
            <form onSubmit={handleChangePassword} className="space-y-3 border-t border-[#525252]/40 pt-4">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[#8B5CF6]" />
                <h4 className="text-xs font-semibold uppercase tracking-wider text-white">
                  Change Password
                </h4>
              </div>

              <div className="space-y-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[#A3A3A3]">Current Password</label>
                  <input
                    type="password"
                    required
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter current password"
                    className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2 text-xs text-white outline-none focus:border-[#8B5CF6]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[#A3A3A3]">New Password (min 8 chars, letter + number)</label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Choose a strong password"
                    className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2 text-xs text-white outline-none focus:border-[#8B5CF6]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[#A3A3A3]">Confirm New Password</label>
                  <input
                    type="password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Confirm new password"
                    className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2 text-xs text-white outline-none focus:border-[#8B5CF6]"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={savingPassword}
                className="btn-important px-4 py-2 text-xs font-semibold"
              >
                {savingPassword ? "Updating Password..." : "Update Password"}
              </button>

              {passwordMsg && (
                <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs text-emerald-200">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                  <span>{passwordMsg}</span>
                </div>
              )}
              {passwordErr && (
                <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-200">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{passwordErr}</span>
                </div>
              )}
            </form>

            {/* Storage Engine Status */}
            <div className="rounded-xl border border-[#525252]/40 bg-[#000000]/30 p-3.5 text-xs text-[#A3A3A3] space-y-1">
              <div className="flex items-center gap-2 text-white font-semibold">
                <Database className="h-3.5 w-3.5 text-[#3B82F6]" />
                <span>Persistent Database Architecture</span>
              </div>
              <p className="text-[11px] leading-relaxed text-[#A3A3A3]">
                Your account data, task histories, execution steps, logs, research candidates, and reports are permanently persisted in an isolated SQLite ACID database (<span className="font-mono text-white">data/z-operator.db</span>) with WAL journaling and strict user scoping.
              </p>
            </div>
          </div>
        </GlowCard>
      </div>
    </div>

  );
}



