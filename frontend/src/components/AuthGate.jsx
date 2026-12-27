import React, { useState } from "react";
import { Shield, Lock, ArrowRight, Terminal, CheckCircle2, AlertCircle, KeyRound } from "lucide-react";
import GlowCard from "./GlowCard.jsx";
import { apiFetch } from "../api.js";
import { signInWithGoogle } from "../firebase.js";

function getPasswordStrength(password) {
  if (!password) return { score: 0, label: "Empty", color: "bg-gray-600" };
  let score = 0;
  if (password.length >= 8) score += 1;
  if (password.length >= 12) score += 1;
  if (/[a-zA-Z]/.test(password)) score += 1;
  if (/[0-9]/.test(password)) score += 1;
  if (/[^a-zA-Z0-9]/.test(password)) score += 1;

  if (score <= 2) return { score, label: "Weak", color: "bg-rose-500" };
  if (score <= 3) return { score, label: "Moderate", color: "bg-amber-500" };
  return { score, label: "Strong", color: "bg-emerald-500" };
}

export default function AuthGate({ onAuthenticated }) {
  const [mode, setMode] = useState("login"); // "login" | "register" | "forgot"
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [successNotice, setSuccessNotice] = useState("");

  // Forgot password state
  const [resetCode, setResetCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [forgotStep, setForgotStep] = useState(1); // 1 = request, 2 = enter code & reset

  const passwordStrength = getPasswordStrength(mode === "register" ? password : newPassword);

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");
    setSuccessNotice("");
    setLoading(true);

    try {
      if (mode === "login") {
        const data = await apiFetch("/api/auth/login", {
          method: "POST",
          body: { email: email.trim(), password },
        });
        onAuthenticated(data.user, data.token);
      } else if (mode === "register") {
        const data = await apiFetch("/api/auth/register", {
          method: "POST",
          body: {
            email: email.trim(),
            password,
            displayName: displayName.trim() || undefined,
          },
        });
        onAuthenticated(data.user, data.token);
      } else if (mode === "forgot") {
        if (forgotStep === 1) {
          const res = await apiFetch("/api/auth/forgot-password", {
            method: "POST",
            body: { email: email.trim() },
          });
          setForgotStep(2);
          if (res.resetCode) {
            setResetCode(res.resetCode);
            setSuccessNotice(
              `Reset code generated: ${res.resetCode}. Choose your new password below.`
            );
          } else {
            setSuccessNotice(res.message || "Reset instructions generated.");
          }
        } else {
          const res = await apiFetch("/api/auth/reset-password", {
            method: "POST",
            body: {
              email: email.trim(),
              codeOrToken: resetCode.trim(),
              newPassword,
            },
          });
          setSuccessNotice(res.message || "Password reset successful. Please sign in.");
          setMode("login");
          setForgotStep(1);
          setPassword("");
          setResetCode("");
          setNewPassword("");
        }
      }
    } catch (err) {
      setError(err.message || "Authentication request failed.");
    } finally {
      setLoading(false);
    }
  }

  async function handleGoogleSignIn() {
    setError("");
    setSuccessNotice("");
    setLoading(true);
    try {
      const { firebaseUser, idToken } = await signInWithGoogle();
      const data = await apiFetch("/api/auth/firebase-sync", {
        method: "POST",
        headers: { Authorization: `Bearer ${idToken}` },
      });
      onAuthenticated(data.user, data.token, firebaseUser);
    } catch (err) {
      const code = err?.code || "";
      if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
        setError("Google sign-in popup was closed before completing.");
      } else if (code === "auth/popup-blocked") {
        setError("Popup was blocked by your browser. Please allow popups for this site and try again.");
      } else if (code === "auth/unauthorized-domain") {
        setError(
          "This domain is not yet authorized in Firebase Authentication. Add it under Firebase Console → Authentication → Settings → Authorized domains."
        );
      } else {
        setError(err.message || "Google sign-in failed.");
      }
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="relative flex min-h-screen items-center justify-center bg-[#000000] px-4 py-12 text-white">
      <div className="ambient-bg" />
      <div className="noise-overlay" />

      <div className="relative z-10 w-full max-w-md">
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#525252]/60 bg-[#262626] text-white shadow-[0_0_30px_rgba(59,130,246,0.3)]">
            <Terminal className="h-7 w-7 text-[#3B82F6]" />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-white">Z-Operator</h1>
          <p className="mt-1.5 text-sm text-[#A3A3A3]">
            Autonomous Chromium Browser Agent Console
          </p>
        </div>

        <GlowCard className="p-6 sm:p-7" glow glowColor="rgba(59, 130, 246, 0.2)">
          {/* Mode Switcher */}
          <div className="mb-5 flex rounded-xl border border-[#525252]/60 bg-[#000000]/60 p-1">
            <button
              type="button"
              onClick={() => {
                setMode("login");
                setError("");
                setSuccessNotice("");
              }}
              className={`flex-1 rounded-lg py-2 text-xs font-semibold uppercase tracking-wider transition ${
                mode === "login"
                  ? "border border-[#3B82F6]/50 bg-gradient-to-r from-[#3B82F6]/25 to-[#8B5CF6]/25 text-white shadow-[0_0_12px_rgba(59,130,246,0.25)]"
                  : "border border-transparent text-[#A3A3A3] hover:text-white"
              }`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("register");
                setError("");
                setSuccessNotice("");
              }}
              className={`flex-1 rounded-lg py-2 text-xs font-semibold uppercase tracking-wider transition ${
                mode === "register"
                  ? "border border-[#8B5CF6]/50 bg-gradient-to-r from-[#8B5CF6]/25 to-[#D946EF]/25 text-white shadow-[0_0_12px_rgba(139,92,246,0.25)]"
                  : "border border-transparent text-[#A3A3A3] hover:text-white"
              }`}
            >
              Create Account
            </button>
            <button
              type="button"
              onClick={() => {
                setMode("forgot");
                setError("");
                setSuccessNotice("");
                setForgotStep(1);
              }}
              className={`flex-1 rounded-lg py-2 text-xs font-semibold uppercase tracking-wider transition ${
                mode === "forgot"
                  ? "border border-[#F59E0B]/50 bg-gradient-to-r from-[#F59E0B]/25 to-[#F97316]/25 text-white shadow-[0_0_12px_rgba(245,158,11,0.25)]"
                  : "border border-transparent text-[#A3A3A3] hover:text-white"
              }`}
            >
              Reset
            </button>
          </div>

          <button
            type="button"
            disabled={loading}
            onClick={handleGoogleSignIn}
            className="mb-4 flex w-full items-center justify-center gap-2.5 rounded-xl border border-[#525252]/70 bg-white px-4 py-2.5 text-sm font-semibold text-[#1f1f1f] shadow-md transition hover:bg-neutral-100 disabled:opacity-60"
          >
            <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
              <path
                fill="#EA4335"
                d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
              />
              <path
                fill="#4285F4"
                d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
              />
              <path
                fill="#FBBC05"
                d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
              />
              <path
                fill="#34A853"
                d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
              />
            </svg>
            <span>Continue with Google (Cloud Sync)</span>
          </button>

          <div className="mb-4 flex items-center gap-3 text-[10px] uppercase tracking-widest text-[#A3A3A3]">
            <div className="h-px flex-1 bg-[#525252]/50" />
            <span>or email &amp; password</span>
            <div className="h-px flex-1 bg-[#525252]/50" />
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            {mode === "register" && (
              <div>
                <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">
                  Display Name
                </label>
                <input
                  type="text"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Alex Chen"
                  autoComplete="name"
                  className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 text-sm text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6] focus:ring-1 focus:ring-[#3B82F6]/50"
                />
              </div>
            )}

            <div>
              <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">
                Email Address
              </label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="operator@example.com"
                autoComplete="email"
                className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 text-sm text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6] focus:ring-1 focus:ring-[#3B82F6]/50"
              />
            </div>

            {(mode === "login" || mode === "register") && (
              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <label className="block text-xs font-medium text-[#A3A3A3]">Password</label>
                  {mode === "login" && (
                    <button
                      type="button"
                      onClick={() => {
                        setMode("forgot");
                        setError("");
                        setSuccessNotice("");
                        setForgotStep(1);
                      }}
                      className="text-[11px] text-[#3B82F6] hover:text-[#8B5CF6] transition-colors"
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Minimum 8 characters"
                  autoComplete={mode === "register" ? "new-password" : "current-password"}
                  className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 text-sm text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6] focus:ring-1 focus:ring-[#3B82F6]/50"
                />
                {mode === "register" && password && (
                  <div className="mt-2 space-y-1">
                    <div className="flex items-center justify-between text-[10px] text-[#A3A3A3]">
                      <span>Password strength: {passwordStrength.label}</span>
                      <span>Requires letter + number</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-[#525252]/40 overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${passwordStrength.color}`}
                        style={{ width: `${Math.min(passwordStrength.score * 25, 100)}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            {mode === "forgot" && forgotStep === 2 && (
              <>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">
                    Reset Code / Token
                  </label>
                  <input
                    type="text"
                    required
                    value={resetCode}
                    onChange={(e) => setResetCode(e.target.value)}
                    placeholder="Enter 6-digit code or reset token"
                    className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 font-mono text-sm text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6]"
                  />
                </div>
                <div>
                  <label className="mb-1.5 block text-xs font-medium text-[#A3A3A3]">
                    New Password
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Min 8 chars, letter + number"
                    className="w-full rounded-xl border border-[#525252]/60 bg-[#000000]/60 px-3.5 py-2.5 text-sm text-white placeholder-[#A3A3A3]/50 outline-none transition focus:border-[#3B82F6]"
                  />
                  {newPassword && (
                    <div className="mt-2 space-y-1">
                      <div className="flex items-center justify-between text-[10px] text-[#A3A3A3]">
                        <span>Strength: {passwordStrength.label}</span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-[#525252]/40 overflow-hidden">
                        <div
                          className={`h-full transition-all duration-300 ${passwordStrength.color}`}
                          style={{ width: `${Math.min(passwordStrength.score * 25, 100)}%` }}
                        />
                      </div>
                    </div>
                  )}
                </div>
              </>
            )}

            {error && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-200">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {successNotice && (
              <div className="flex items-start gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-200">
                <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{successNotice}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="btn-primary w-full py-3 text-sm font-semibold tracking-wide"
            >
              <span>
                {loading
                  ? mode === "register"
                    ? "Creating account..."
                    : mode === "forgot"
                      ? forgotStep === 1
                        ? "Generating code..."
                        : "Resetting password..."
                      : "Signing in..."
                  : mode === "register"
                    ? "Create Operator Account"
                    : mode === "forgot"
                      ? forgotStep === 1
                        ? "Request Reset Code"
                        : "Confirm New Password"
                      : "Enter Console"}
              </span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </form>

          <div className="mt-5 flex items-start gap-2.5 rounded-xl border border-[#525252]/40 bg-[#000000]/30 p-3 text-[11px] leading-relaxed text-[#A3A3A3]">
            <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#3B82F6]" />
            <span>
              Durable cloud persistence: sign in with Google to automatically sync tasks, execution steps, logs, research records, reports, and settings to Firebase Cloud Firestore across restarts and redeploys. Existing email/password accounts remain preserved and link automatically when signing in with the same verified Google email.
            </span>
          </div>
        </GlowCard>

        <div className="mt-5 flex items-center justify-center gap-4 text-xs text-[#A3A3A3]">
          <a
            href="/browser-test"
            className="inline-flex items-center gap-1 text-[#A3A3A3] transition hover:text-white"
          >
            <Lock className="h-3 w-3" />
            Chromium Diagnostic
          </a>
          <span>•</span>
          <a href="/demo/crm.html" className="text-[#A3A3A3] transition hover:text-white">
            Demo CRM Surface
          </a>
        </div>
      </div>
    </div>

  );
}
