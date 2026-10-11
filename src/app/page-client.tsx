"use client";

import { useState, useEffect, useCallback, useRef, Fragment } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/utils/supabase/client";
import { formatMinorAmount } from "@/utils/billing/format";
import type { User as SupabaseUser } from "@supabase/supabase-js";
import {
  AreaChart,
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
} from "recharts";
import { 
  Bot, 
  LayoutDashboard, 
  MessageSquare, 
  Settings, 
  Link2, 
  Plus, 
  RefreshCw, 
  CheckCircle2, 
  Search, 
  User, 
  Clock, 
  Code, 
  Copy, 
  Check, 
  Terminal, 
  Menu, 
  X, 
  TrendingUp, 
  MessageSquareText, 
  Activity, 
  Database,
  LogOut,
  Palette,
  Trash2,
  AlertTriangle,
  ChevronDown,
  Sparkles,
  Sliders,
  ShieldAlert,
  Mail,
  Zap,
  Sun,
  Moon,
  Upload,
  Save,
  Pen,
  Phone,
  Building2,
  Briefcase,
  Globe,
  Loader2,
  Users,
  UserPlus,
} from "lucide-react";

import { PLAN_CONFIGS, PLAN_PRICING, getPlanConfig, planTierRank, type PurchasablePlanTier } from "@/config/plans";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Navigation Tabs
type Tab = "overview" | "factory" | "design" | "logs" | "leads" | "settings" | "account";

interface BotRecord {
  id: string;
  name: string;
  website_url: string;
  website_data?: string;
  system_prompt?: string;
  ai_model?: string;
  temperature?: number;
  confidence_threshold?: number;
  fallback_response?: string;
  primary_color?: string;
  bubble_color?: string;
  container_background?: string;
  logo_url?: string;
  launcher_style?: string;
  remove_branding?: boolean;
  created_at: string;
  access_role?: "owner" | "agent";
}

interface TeamMember {
  id: string;
  owner_id: string;
  user_id: string;
  email: string;
  role: string;
  status: "pending" | "accepted" | "revoked";
  invited_at: string;
  accepted_at: string | null;
}

interface HistoryPoint {
  date: string;
  count: number;
}

interface VolumePoint {
  date: string;
  messages: number;
  conversations: number;
  count: number;
}

interface AnalyticsData {
  totalConversations: number;
  totalMessages: number;
  handoffCount: number;
  avgMessagesPerSession: number;
  volumeOverTime: VolumePoint[];
  liveSessionsHistory: HistoryPoint[];
  conversationsHistory: HistoryPoint[];
  messagesHistory: HistoryPoint[];
  handoffsHistory: HistoryPoint[];
  avgMessagesPerSessionHistory: HistoryPoint[];
  messageVolumeHistory: { date: string; messages: number; conversations: number }[];
}

interface LogMessage {
  id: string;
  sender: "user" | "bot" | "agent";
  message_text: string;
  created_at: string;
}

interface LogSession {
  id: string;
  visitor: string;
  status: string; // 'active' | 'needs_human' | 'human_takeover' | 'resolved'
  priority: boolean;
  user_email?: string | null;
  last_message_at: string;
  created_at: string;
  messages: LogMessage[];
}

export default function Dashboard() {
  const router = useRouter();
  const supabaseRef = useState(() => createClient())[0];

  // Theme state
  const [theme, setTheme] = useState<"light" | "dark">("dark");

  useEffect(() => {
    const savedTheme = localStorage.getItem("bbot_theme") as "light" | "dark" | null;
    if (savedTheme) {
      setTheme(savedTheme);
      if (savedTheme === "dark") {
        document.documentElement.classList.add("dark");
      } else {
        document.documentElement.classList.remove("dark");
      }
    } else {
      // Default to dark mode
      document.documentElement.classList.add("dark");
    }
  }, []);

  const toggleTheme = () => {
    const newTheme = theme === "dark" ? "light" : "dark";
    setTheme(newTheme);
    localStorage.setItem("bbot_theme", newTheme);
    if (newTheme === "dark") {
      document.documentElement.classList.add("dark");
    } else {
      document.documentElement.classList.remove("dark");
    }
  };

  // Auth & Profile & Subscription state
  const [user, setUser] = useState<SupabaseUser | null>(null);
  const [userPlan, setUserPlan] = useState<string>("free");
  const [subscriptionInfo, setSubscriptionInfo] = useState<{
    status: string;
    current_period_end: string | null;
  }>({ status: 'active', current_period_end: null });
  const [billingHistory, setBillingHistory] = useState<{ created_at: string; amount: number | string; currency?: string; status: string }[]>([]);
  const [loadingSubscription, setLoadingSubscription] = useState(false);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [billingCycleChoice, setBillingCycleChoice] = useState<"monthly" | "annual">("monthly");
  const [loading, setLoading] = useState(true);
  const [fullName, setFullName] = useState("");
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileEditing, setProfileEditing] = useState(false);
  const [profileMessage, setProfileMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [profileForm, setProfileForm] = useState({
    full_name: "",
    phone: "",
    company: "",
    job_title: "",
    country: "",
  });
  const [profileEmail, setProfileEmail] = useState("");

  // Layout & Active Bot State
  const [activeTab, setActiveTab] = useState<Tab>("overview");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [bots, setBots] = useState<BotRecord[]>([]);
  const [currentBotId, setCurrentBotId] = useState<string>("");
  const [currentBot, setCurrentBot] = useState<BotRecord | null>(null);

  // Team Access State (invite-only Agent role)
  const [memberships, setMemberships] = useState<{ id: string; owner_id: string; role: string; status: string }[]>([]);
  const [teamMembers, setTeamMembers] = useState<TeamMember[] | null>(null);
  const [teamLoading, setTeamLoading] = useState(false);
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviting, setInviting] = useState(false);
  const [teamMessage, setTeamMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  // Shown once after provisioning; never persisted, so a reload loses it by design.
  const [credential, setCredential] = useState<{ email: string; password: string } | null>(null);
  const [credentialCopied, setCredentialCopied] = useState(false);
  const [resettingMemberId, setResettingMemberId] = useState<string | null>(null);

  // New Bot Modal State
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newBotName, setNewBotName] = useState("");
  const [newBotUrl, setNewBotUrl] = useState("");
  const [creatingBot, setCreatingBot] = useState(false);
  const [createBotError, setCreateBotError] = useState("");

  // Factory Settings Form State (Module 2)
  const [factoryForm, setFactoryForm] = useState({
    name: "",
    system_prompt: "You are a helpful AI customer support assistant.",
    ai_model: "gpt-4o-mini",
    temperature: 0.7,
    confidence_threshold: 0.5,
    fallback_response: "I'm sorry, I don't have that information.",
  });
  const [savingFactory, setSavingFactory] = useState(false);
  const [factorySaveMessage, setFactorySaveMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Delete Confirmation Modal State
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [deleteConfirmInput, setDeleteConfirmInput] = useState("");
  const [deletingBot, setDeletingBot] = useState(false);

  // Copy Bot ID feedback state
  const [copiedBotId, setCopiedBotId] = useState<string | null>(null);

  // Design Tab Live Preview Toggle State
  const [previewIsOpen, setPreviewIsOpen] = useState(true);

  // Design Tab State (Module 3)
  const [designForm, setDesignForm] = useState({
    primary_color: "#6366f1",
    bubble_color: "#f3f4f6",
    container_background: "#ffffff",
    logo_url: "",
    launcher_style: "chat-bubble",
    remove_branding: false,
  });
  const [savingDesign, setSavingDesign] = useState(false);
  const [designSaveMessage, setDesignSaveMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const handleAvatarUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 2 * 1024 * 1024) {
      alert("Image size must be less than 2MB.");
      return;
    }

    const reader = new FileReader();
    reader.onloadend = () => {
      setDesignForm((prev) => ({
        ...prev,
        logo_url: reader.result as string,
      }));
    };
    reader.readAsDataURL(file);
  };

  // Dashboard Analytics State (Module 1)
  const [analytics, setAnalytics] = useState<AnalyticsData>({
    totalConversations: 0,
    totalMessages: 0,
    handoffCount: 0,
    avgMessagesPerSession: 0,
    volumeOverTime: [],
    liveSessionsHistory: [],
    conversationsHistory: [],
    messagesHistory: [],
    handoffsHistory: [],
    avgMessagesPerSessionHistory: [],
    messageVolumeHistory: [],
  });
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);

  // Interaction Logs State (Module 4)
  const [chatSessions, setChatSessions] = useState<LogSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>("");
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [logSearchQuery, setLogSearchQuery] = useState("");

  // Deployment code state
  const [copiedCode, setCopiedCode] = useState(false);

  // Knowledge & Training State
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadMessage, setUploadMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Web Scraper State
  const [scrapeUrl, setScrapeUrl] = useState("");
  const [scraping, setScraping] = useState(false);
  const [scrapeMessage, setScrapeMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Human Handoffs / Leads State
  interface LeadRecord {
    id: string;
    bot_id: string;
    session_id?: string | null;
    email?: string | null;
    name?: string | null;
    user_query?: string | null;
    status: 'pending' | 'resolved';
    created_at: string;
  }
  const [leads, setLeads] = useState<LeadRecord[]>([]);
  const [loadingLeads, setLoadingLeads] = useState(false);
  // Handoff whose full issue text is expanded in the leads table
  const [expandedLeadId, setExpandedLeadId] = useState<string>("");
  // Agent reply composer (Interaction Logs)
  const [agentReply, setAgentReply] = useState("");
  const [agentReplySending, setAgentReplySending] = useState(false);
  const [agentReplyError, setAgentReplyError] = useState<string | null>(null);
  const [sessionStatusSaving, setSessionStatusSaving] = useState(false);
  // Session id requested by a handoff deep link (?tab=logs&session=…), consumed
  // by loadLogs so a refresh lands on the same conversation.
  const deepLinkSessionRef = useRef<string>("");
  const [missingDeepLink, setMissingDeepLink] = useState<string>("");

  // 1. Initial Load & Auth Check
  useEffect(() => {
    let isMounted = true;

    async function loadInitialData() {
      try {
        const { data: { user } } = await supabaseRef.auth.getUser();
        if (!isMounted) return;

        if (!user) {
          router.push("/login");
          return;
        }

        setUser(user);
        setFullName(user.user_metadata?.full_name || "");
        setProfileEmail(user.email || "");

        // Fetch user profile from database
        try {
          const profileRes = await fetch("/api/user/profile");
          const profileData = await profileRes.json();
          if (profileRes.ok && profileData.profile) {
            const p = profileData.profile;
            setProfileForm({
              full_name: p.full_name || "",
              phone: p.phone || "",
              company: p.company || "",
              job_title: p.job_title || "",
              country: p.country || "",
            });
            if (p.full_name) setFullName(p.full_name);
          }
        } catch (profileErr) {
          console.warn("Error loading profile:", profileErr);
        }

        // Fetch user bots
        const res = await fetch("/api/bots");
        const data = await res.json();

        if (!isMounted) return;

        if (responseOk(data)) {
          setBots(data.bots || []);
          if (data.userPlan) setUserPlan(data.userPlan);
          if (Array.isArray(data.memberships)) setMemberships(data.memberships);
          if (data.bots && data.bots.length > 0) {
            setCurrentBotId(data.bots[0].id);
            setCurrentBot(data.bots[0]);
          }
        }

        // Fetch subscription & billing history
        try {
          const subRes = await fetch('/api/user/subscription');
          const subData = await subRes.json();
          if (subRes.ok && subData.subscription) {
            setUserPlan(subData.subscription.plan || 'free');
            setSubscriptionInfo({
              status: subData.subscription.status || 'active',
              current_period_end: subData.subscription.current_period_end || null,
            });
            setBillingHistory(subData.billingHistory || []);
          }
        } catch (subErr) {
          console.warn('Error loading subscription info:', subErr);
        }
      } catch (err) {
        console.error("Initialization error:", err);
      } finally {
        if (isMounted) setLoading(false);
      }
    }

    loadInitialData();

    return () => {
      isMounted = false;
    };
  }, [router, supabaseRef]);

  // Helper check
  function responseOk(data: any) {
    return data && !data.error;
  }

  // 2. Fetch Active Bot details when currentBotId changes
  const loadBotDetails = useCallback(async (botId: string) => {
    if (!botId) return;
    try {
      const res = await fetch(`/api/bots/${botId}`);
      const data = await res.json();
      if (responseOk(data) && data.bot) {
        const b = data.bot;
        setCurrentBot({ ...b, access_role: data.access_role ?? b.access_role });
        setFactoryForm({
          name: b.name || "",
          system_prompt: b.system_prompt || "You are a helpful AI customer support assistant.",
          ai_model: b.ai_model || "gpt-4o-mini",
          temperature: typeof b.temperature === "number" ? b.temperature : 0.7,
          confidence_threshold: typeof b.confidence_threshold === "number" ? b.confidence_threshold : 0.5,
          fallback_response: b.fallback_response || "I'm sorry, I don't have that information.",
        });

        setDesignForm({
          primary_color: b.primary_color || "#6366f1",
          bubble_color: b.bubble_color || "#f3f4f6",
          container_background: b.container_background || "#ffffff",
          logo_url: b.logo_url || "",
          launcher_style: b.launcher_style || "chat-bubble",
          remove_branding: Boolean(b.remove_branding),
        });
      }
    } catch (err) {
      console.error("Error loading bot details:", err);
    }
  }, []);

  // 3. Fetch Analytics for currentBotId
  const loadAnalytics = useCallback(async (botId: string) => {
    if (!botId) return;
    setLoadingAnalytics(true);
    try {
      const res = await fetch(`/api/bots/${botId}/analytics`);
      const data = await res.json();
      if (responseOk(data) && data.analytics) {
        setAnalytics(data.analytics);
      }
    } catch (err) {
      console.error("Error fetching analytics:", err);
    } finally {
      setLoadingAnalytics(false);
    }
  }, []);

  // 4. Fetch Logs for currentBotId
  const loadLogs = useCallback(async (botId: string) => {
    if (!botId) return;
    setLoadingLogs(true);
    try {
      const res = await fetch(`/api/bots/${botId}/logs`);
      const data = await res.json();
      if (!res.ok || data.error) {
        console.error("Error fetching logs:", data.error ?? res.statusText);
        return;
      }
      // Use Array.isArray so an empty array [] still passes — don't rely on truthiness
      const sessions: LogSession[] = Array.isArray(data.sessions) ? data.sessions : [];
      setChatSessions(sessions);

      const wanted = deepLinkSessionRef.current;
      if (wanted) {
        deepLinkSessionRef.current = "";
        if (sessions.some((s) => s.id === wanted)) {
          setSelectedSessionId(wanted);
        } else {
          // Deleted or other-workspace session — fall back, but say which id is gone
          setMissingDeepLink(wanted);
          setSelectedSessionId(sessions[0]?.id ?? "");
        }
      } else if (sessions.length > 0) {
        setSelectedSessionId(sessions[0].id);
      } else {
        setSelectedSessionId("");
      }
    } catch (err) {
      console.error("Error fetching logs:", err);
    } finally {
      setLoadingLogs(false);
    }
  }, []);

  // 5. Fetch Leads for currentBotId
  const loadLeads = useCallback(async (botId: string) => {
    if (!botId) return;
    setLoadingLeads(true);
    try {
      const res = await fetch(`/api/bots/${botId}/leads`);
      const data = await res.json();
      if (responseOk(data) && Array.isArray(data.leads)) {
        setLeads(data.leads);
      }
    } catch (err) {
      console.error("Error fetching leads:", err);
    } finally {
      setLoadingLeads(false);
    }
  }, []);

  const handleToggleLeadStatus = async (leadId: string, currentStatus: 'pending' | 'resolved') => {
    if (!currentBotId) return;
    const newStatus = currentStatus === 'pending' ? 'resolved' : 'pending';

    // Optimistic update
    setLeads((prev) =>
      prev.map((l) => (l.id === leadId ? { ...l, status: newStatus } : l))
    );

    try {
      const res = await fetch(`/api/bots/${currentBotId}/leads`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId, status: newStatus }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        // Revert optimistic update
        setLeads((prev) =>
          prev.map((l) => (l.id === leadId ? { ...l, status: currentStatus } : l))
        );
        alert(data.error || "Failed to update lead status");
      }
    } catch (err) {
      // Revert optimistic update
      setLeads((prev) =>
        prev.map((l) => (l.id === leadId ? { ...l, status: currentStatus } : l))
      );
      console.error("Failed to toggle lead status:", err);
    }
  };

  // Trigger loads when active bot changes
  useEffect(() => {
    if (currentBotId) {
      loadBotDetails(currentBotId);
      loadAnalytics(currentBotId);
      loadLogs(currentBotId);
      loadLeads(currentBotId);
    }
  }, [currentBotId, loadBotDetails, loadAnalytics, loadLogs, loadLeads]);

  // ── Team Access Derivations ──────────────────────────────────────────────
  const ownedBots = bots.filter((b) => (b.access_role ?? "owner") === "owner");
  const agentOnly = memberships.length > 0 && ownedBots.length === 0;
  const activeBotRecord = bots.find((b) => b.id === currentBotId);
  const currentBotIsAgent = (activeBotRecord?.access_role ?? currentBot?.access_role) === "agent";

  // Owner-only tabs are unreachable while an agent-workspace bot is selected.
  useEffect(() => {
    if (currentBotIsAgent && (activeTab === "factory" || activeTab === "design" || activeTab === "settings")) {
      setActiveTab("overview");
    }
  }, [currentBotIsAgent, activeTab]);

  // ── Team Members Management (owner only) ─────────────────────────────────
  const loadTeamMembers = useCallback(async () => {
    setTeamLoading(true);
    try {
      const res = await fetch("/api/team");
      const data = await res.json();
      if (res.ok && Array.isArray(data.members)) {
        setTeamMembers(data.members);
      } else {
        setTeamMessage({ type: "error", text: data.error || "Failed to load team members." });
      }
    } catch {
      setTeamMessage({ type: "error", text: "Failed to load team members." });
    } finally {
      setTeamLoading(false);
    }
  }, []);

  useEffect(() => {
    if (user && !agentOnly && activeTab === "account" && teamMembers === null && !teamLoading) {
      loadTeamMembers();
    }
  }, [user, agentOnly, activeTab, teamMembers, teamLoading, loadTeamMembers]);

  const showCredential = (email: string, password: string) => {
    setCredential({ email, password });
    setCredentialCopied(false);
  };

  const handleInviteMember = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviting(true);
    setTeamMessage(null);
    const email = inviteEmail.trim();
    try {
      const res = await fetch("/api/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setTeamMessage({ type: "error", text: data.error || "Failed to create the team member." });
        return;
      }
      if (data.password) showCredential(email, data.password);
      setTeamMessage({
        type: "success",
        text: `${email} now has Agent access. Pass the password to them yourself — it is shown only once.`,
      });
      setInviteEmail("");
      await loadTeamMembers();
    } catch {
      setTeamMessage({ type: "error", text: "Failed to create the team member." });
    } finally {
      setInviting(false);
    }
  };

  const handleResetMemberPassword = async (member: TeamMember) => {
    if (!window.confirm(`Reset ${member.email}'s password? Their current password stops working immediately.`)) return;
    setResettingMemberId(member.id);
    setTeamMessage(null);
    try {
      const res = await fetch(`/api/team/${member.id}/reset-password`, { method: "POST" });
      const data = await res.json();
      if (!res.ok || data.error) {
        setTeamMessage({ type: "error", text: data.error || "Failed to reset the password." });
        return;
      }
      showCredential(member.email, data.password);
      setTeamMessage({ type: "success", text: `New password created for ${member.email}. Send it to them — it is shown only once.` });
    } catch {
      setTeamMessage({ type: "error", text: "Failed to reset the password." });
    } finally {
      setResettingMemberId(null);
    }
  };

  // A revoked row keeps its email; re-adding mints a fresh credential.
  const handleReaddMember = async (member: TeamMember) => {
    setResettingMemberId(member.id);
    setTeamMessage(null);
    try {
      const res = await fetch("/api/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: member.email }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setTeamMessage({ type: "error", text: data.error || "Failed to re-add this team member." });
        return;
      }
      if (data.password) showCredential(member.email, data.password);
      setTeamMessage({ type: "success", text: `${member.email} was re-added with a new password.` });
      await loadTeamMembers();
    } catch {
      setTeamMessage({ type: "error", text: "Failed to re-add this team member." });
    } finally {
      setResettingMemberId(null);
    }
  };

  const handleCopyCredential = async () => {
    if (!credential) return;
    try {
      await navigator.clipboard.writeText(`${credential.email}\n${credential.password}`);
      setCredentialCopied(true);
    } catch {
      setTeamMessage({ type: "error", text: "Copy failed. Select the text and copy it manually." });
    }
  };

  const handleRemoveMember = async (member: TeamMember) => {
    if (!window.confirm(`Revoke ${member.email}'s access? Their password stops working and they immediately lose access to this workspace.`)) return;
    setTeamMessage(null);
    try {
      const res = await fetch(`/api/team/${member.id}`, { method: "DELETE" });
      const data = await res.json();
      if (!res.ok || data.error) {
        setTeamMessage({ type: "error", text: data.error || "Failed to revoke access." });
        return;
      }
      setCredential(null);
      setTeamMessage({ type: "success", text: `${member.email}'s access and password have been revoked.` });
      await loadTeamMembers();
    } catch {
      setTeamMessage({ type: "error", text: "Failed to revoke access." });
    }
  };

  // ── Handlers ─────────────────────────────────────────────────────────────

  // Create Bot
  const handleCreateBot = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingBot(true);
    setCreateBotError("");

    try {
      const res = await fetch("/api/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: newBotName, website_url: newBotUrl }),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        setCreateBotError(data.error || "Failed to create bot.");
        return;
      }

      const created = data.bot;
      setBots((prev) => [created, ...prev]);
      setCurrentBotId(created.id);
      setCurrentBot(created);
      setShowCreateModal(false);
      setNewBotName("");
      setNewBotUrl("");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error creating bot";
      setCreateBotError(msg);
    } finally {
      setCreatingBot(false);
    }
  };

  // Handle Checkout
  const handleCheckout = async (planTier: string, billingCycle: string) => {
    if (!user?.email) return;
    setCheckoutLoading(true);
    try {
      const res = await fetch("/api/payments/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planTier,
          billingCycle,
          userEmail: user.email,
        }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        alert(data.error || "Failed to start checkout");
        return;
      }
      if (data.url) {
        window.location.href = data.url;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Checkout failed";
      alert(msg);
    } finally {
      setCheckoutLoading(false);
    }
  };

  // Save Factory Settings (Module 2)
  const handleSaveFactory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBotId) return;
    setSavingFactory(true);
    setFactorySaveMessage(null);

    try {
      const res = await fetch(`/api/bots/${currentBotId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(factoryForm),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        setFactorySaveMessage({ type: "error", text: data.error || "Failed to save settings." });
      } else {
        setFactorySaveMessage({ type: "success", text: "Assistant settings updated successfully!" });
        setCurrentBot(data.bot);
        setBots((prev) => prev.map((b) => (b.id === currentBotId ? { ...b, ...data.bot } : b)));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Save failed";
      setFactorySaveMessage({ type: "error", text: msg });
    } finally {
      setSavingFactory(false);
    }
  };

  // Delete Assistant (Module 2 double-confirmation)
  const handleDeleteBot = async () => {
    if (!currentBotId || !currentBot) return;
    setDeletingBot(true);

    try {
      const res = await fetch(`/api/bots/${currentBotId}`, {
        method: "DELETE",
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        alert(data.error || "Failed to delete bot");
        return;
      }

      // Remove from state
      const remaining = bots.filter((b) => b.id !== currentBotId);
      setBots(remaining);
      setShowDeleteModal(false);
      setDeleteConfirmInput("");

      if (remaining.length > 0) {
        setCurrentBotId(remaining[0].id);
        setCurrentBot(remaining[0]);
      } else {
        setCurrentBotId("");
        setCurrentBot(null);
      }
    } catch (err) {
      console.error("Failed to delete bot:", err);
    } finally {
      setDeletingBot(false);
    }
  };

  // Save Design Settings (Module 3)
  const handleSaveDesign = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBotId) return;
    setSavingDesign(true);
    setDesignSaveMessage(null);

    try {
      const res = await fetch(`/api/bots/${currentBotId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(designForm),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        setDesignSaveMessage({ type: "error", text: data.error || "Failed to save design." });
      } else {
        setDesignSaveMessage({ type: "success", text: "Widget design saved! Live widget updated." });
        setCurrentBot(data.bot);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Save failed";
      setDesignSaveMessage({ type: "error", text: msg });
    } finally {
      setSavingDesign(false);
    }
  };

  // Save profile
  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (profileSaving) return;
    setProfileSaving(true);
    setProfileMessage(null);

    const trimmedName = profileForm.full_name.trim();
    if (!trimmedName) {
      setProfileMessage({ type: "error", text: "Full name is required." });
      setProfileSaving(false);
      return;
    }
    if (trimmedName.length > 200) {
      setProfileMessage({ type: "error", text: "Name must be under 200 characters." });
      setProfileSaving(false);
      return;
    }
    if (profileForm.phone.trim() && profileForm.phone.trim().length > 30) {
      setProfileMessage({ type: "error", text: "Phone number is too long." });
      setProfileSaving(false);
      return;
    }
    if (profileForm.company.trim().length > 200) {
      setProfileMessage({ type: "error", text: "Company name is too long." });
      setProfileSaving(false);
      return;
    }
    if (profileForm.job_title.trim().length > 200) {
      setProfileMessage({ type: "error", text: "Job title is too long." });
      setProfileSaving(false);
      return;
    }
    if (profileForm.country.trim().length > 100) {
      setProfileMessage({ type: "error", text: "Country name is too long." });
      setProfileSaving(false);
      return;
    }

    try {
      const res = await fetch("/api/user/profile", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(profileForm),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        setProfileMessage({ type: "error", text: data.error || "Failed to save profile." });
      } else {
        const p = data.profile;
        setProfileForm({
          full_name: p.full_name || "",
          phone: p.phone || "",
          company: p.company || "",
          job_title: p.job_title || "",
          country: p.country || "",
        });
        if (p.full_name) setFullName(p.full_name);
        setProfileEditing(false);
        setProfileMessage({ type: "success", text: "Profile saved successfully." });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to save profile.";
      setProfileMessage({ type: "error", text: msg });
    } finally {
      setProfileSaving(false);
    }
  };

  // Cancel editing — discard unsaved changes
  const handleCancelProfileEdit = () => {
    // Re-fetch from server to restore saved values
    fetch("/api/user/profile")
      .then((r) => r.json())
      .then((data) => {
        if (data.profile) {
          const p = data.profile;
          setProfileForm({
            full_name: p.full_name || "",
            phone: p.phone || "",
            company: p.company || "",
            job_title: p.job_title || "",
            country: p.country || "",
          });
        }
      })
      .catch(() => {});
    setProfileEditing(false);
    setProfileMessage(null);
  };

  // Logout
  const handleLogout = async () => {
    await supabaseRef.auth.signOut();
    router.push("/login");
  };

  // Upload Knowledge Source
  const handleUploadKnowledge = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBotId || !uploadFile) return;
    setUploading(true);
    setUploadMessage(null);

    const formData = new FormData();
    formData.append("file", uploadFile);
    formData.append("botId", currentBotId);

    try {
      const res = await fetch("/api/upload", {
        method: "POST",
        body: formData,
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setUploadMessage({ type: "error", text: data.error || "Upload failed." });
      } else {
        setUploadMessage({ type: "success", text: "Knowledge source uploaded and processed successfully!" });
        setUploadFile(null);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Upload error";
      setUploadMessage({ type: "error", text: msg });
    } finally {
      setUploading(false);
    }
  };

  // Scrape Website Handler
  const handleScrapeWebsite = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentBotId) return;
    const targetUrl = scrapeUrl.trim() || currentBot?.website_url || "";
    if (!targetUrl) return;

    setScraping(true);
    setScrapeMessage(null);

    try {
      const res = await fetch("/api/scrape", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ website_url: targetUrl, bot_id: currentBotId }),
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        setScrapeMessage({ type: "error", text: data.error || "Scrape failed. Check the URL and try again." });
      } else {
        setScrapeMessage({
          type: "success",
          text: `✓ Indexed ${data.pages_crawled ?? 1} page${(data.pages_crawled ?? 1) !== 1 ? "s" : ""} · ${data.chunks_saved ?? "—"} chunks saved (${((data.total_chars ?? 0) / 1000).toFixed(1)}k chars)`,
        });
        // Refresh bot to reflect new website_url if it changed
        if (scrapeUrl.trim()) {
          await loadBotDetails(currentBotId);
        }
        setScrapeUrl("");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Scrape error";
      setScrapeMessage({ type: "error", text: msg });
    } finally {
      setScraping(false);
    }
  };

  const setSessionStatus = async (status: 'active' | 'human_takeover' | 'needs_human' | 'resolved') => {
    const sessionId = selectedLogSession?.id;
    if (!sessionId || !currentBotId || sessionStatusSaving) return;
    setSessionStatusSaving(true);
    try {
      const res = await fetch(`/api/bots/${currentBotId}/sessions/${sessionId}/takeover`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.session) {
        setAgentReplyError(data.error || "Failed to change the conversation status.");
        return;
      }
      setChatSessions((prev) =>
        prev.map((s) => (s.id === sessionId ? { ...s, status: data.session.status } : s))
      );
    } catch {
      setAgentReplyError("Network error — the status was not changed.");
    } finally {
      setSessionStatusSaving(false);
    }
  };

  // Filter sessions in Interaction Logs
  const filteredSessions = chatSessions.filter((s) => {
    if (!logSearchQuery.trim()) return true;
    const q = logSearchQuery.toLowerCase();
    return (
      s.visitor.toLowerCase().includes(q) ||
      (s.user_email && s.user_email.toLowerCase().includes(q)) ||
      s.messages.some((m) => m.message_text.toLowerCase().includes(q))
    );
  });

  const selectedLogSession = chatSessions.find((s) => s.id === selectedSessionId) || chatSessions[0];

  // ── Handoff deep links ───────────────────────────────────────────────────
  // A handoff opens its exact conversation at ?tab=logs&session=<uuid>, so the
  // link survives a refresh and never depends on list position.
  const VALID_TABS: Tab[] = ["overview", "factory", "design", "logs", "leads", "settings", "account"];

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab") as Tab | null;
    const session = params.get("session") ?? "";
    if (tab && VALID_TABS.includes(tab)) setActiveTab(tab);
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)) {
      deepLinkSessionRef.current = session;
      setMissingDeepLink("");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    params.set("tab", activeTab);
    const session = activeTab === "logs" ? (selectedSessionId || deepLinkSessionRef.current) : "";
    if (session) params.set("session", session);
    else params.delete("session");
    const query = params.toString();
    window.history.replaceState(null, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
  }, [activeTab, selectedSessionId]);

  const openHandoffConversation = (lead: LeadRecord) => {
    const sessionId = lead.session_id ?? "";
    if (!sessionId) {
      alert("This handoff has no linked conversation — it was captured before requests were tied to chat sessions.");
      return;
    }
    setMissingDeepLink("");
    setActiveTab("logs");
    if (chatSessions.some((s) => s.id === sessionId)) {
      deepLinkSessionRef.current = "";
      setSelectedSessionId(sessionId);
      return;
    }
    // Not in the loaded list yet — let loadLogs select it once the sessions arrive.
    deepLinkSessionRef.current = sessionId;
    if (currentBotId) loadLogs(currentBotId);
  };

  const submitAgentReply = async () => {
    const text = agentReply.trim();
    const sessionId = selectedLogSession?.id;
    if (!text || !sessionId || !currentBotId || agentReplySending) return;

    setAgentReplySending(true);
    setAgentReplyError(null);
    try {
      const res = await fetch(`/api/bots/${currentBotId}/sessions/${sessionId}/agent-reply`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ message: text }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.message) {
        setAgentReplyError(data.error || "Failed to send the reply.");
        return;
      }
      const sent: LogMessage = data.message;
      setChatSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                messages: [...s.messages, sent],
                status: data.session_status ?? s.status,
                last_message_at: sent.created_at,
              }
            : s
        )
      );
      setAgentReply("");
    } catch {
      setAgentReplyError("Network error — the reply was not sent. Please try again.");
    } finally {
      setAgentReplySending(false);
    }
  };

  const navigation = [
    { id: "overview" as Tab, name: "Overview", icon: LayoutDashboard },
    { id: "factory" as Tab, name: "Assistant Factory", icon: Bot },
    { id: "design" as Tab, name: "Design Assistant", icon: Palette },
    { id: "logs" as Tab, name: "Interaction Logs", icon: MessageSquare },
    { id: "leads" as Tab, name: "Human Handoffs / Leads", icon: ShieldAlert },
    { id: "settings" as Tab, name: "Deployment Settings", icon: Settings },
    { id: "account" as Tab, name: "Account Settings", icon: User },
  ];

  // Agents only see conversation/lead tabs for the owner's workspace.
  const visibleNavigation = currentBotIsAgent
    ? navigation.filter((n) => n.id !== "factory" && n.id !== "design" && n.id !== "settings")
    : navigation;

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-950 flex flex-col items-center justify-center p-4">
        <div className="flex flex-col items-center space-y-4">
          <div className="w-12 h-12 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-gray-400 text-sm animate-pulse">Loading B.bot Dashboard...</p>
        </div>
      </div>
    );
  }

  const activePlanConfig = getPlanConfig(userPlan);
  const activeSessionId = selectedLogSession?.id ?? "";
  const activeSessionHandoff = leads.find((l) => l.session_id && l.session_id === activeSessionId) ?? null;
  const isApexPlan = userPlan?.toLowerCase() === "apex";
  const isStarterPlan = userPlan?.toLowerCase() === "starter" || userPlan?.toLowerCase() === "pro";
  const isMaxBotsReached = ownedBots.length >= activePlanConfig.maxBots;

  return (
    <div className="flex h-screen overflow-hidden bg-gray-50 dark:bg-[#0a0a0a] text-gray-900 dark:text-gray-100">
      
      {/* ── Sidebar ── */}
      <aside className="hidden md:flex flex-col w-64 bg-white dark:bg-[#111] border-r border-gray-200 dark:border-gray-800 h-full flex-shrink-0">
        <div className="p-5 flex items-center justify-between border-b border-gray-100 dark:border-gray-800">
          <div className="flex items-center space-x-3">
            <div className="w-9 h-9 rounded-xl flex items-center justify-center overflow-hidden">
              <img src="/logo-transparent.png" alt="B.bot Logo" className="w-full h-full object-cover" />
            </div>
            <div>
              <span className="text-lg font-bold text-gray-900 dark:text-white leading-none block">B.bot</span>
              <span className="text-[10px] uppercase tracking-wider font-semibold text-indigo-600 dark:text-indigo-400">
                {agentOnly ? "AGENT ACCESS" : userPlan ? `${userPlan.toUpperCase()} PLAN` : "TRY IT PLAN"}
              </span>
            </div>
          </div>
        </div>

        {/* Dynamic Bot Selector Dropdown (Module 1) */}
        <div className="p-4 border-b border-gray-100 dark:border-gray-800/80">
          <label className="block text-xs font-semibold uppercase text-gray-400 mb-2">Active Assistant</label>
          <div className="relative">
            <select
              value={currentBotId}
              onChange={(e) => {
                if (e.target.value === "NEW_BOT") {
                  setShowCreateModal(true);
                } else {
                  setCurrentBotId(e.target.value);
                }
              }}
              className="w-full appearance-none bg-gray-50 dark:bg-gray-900/80 border border-gray-200 dark:border-gray-700 text-gray-900 dark:text-white text-sm rounded-xl px-3 py-2.5 pr-8 focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer font-medium"
            >
              {bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name || `Assistant ${b.id.slice(0, 6)}`}
                </option>
              ))}
              {!agentOnly && (
                <option value="NEW_BOT" className="text-indigo-600 font-semibold" disabled={isMaxBotsReached}>
                  {isMaxBotsReached ? `Limit Reached (${ownedBots.length}/${activePlanConfig.maxBots})` : `+ Create New Bot (Max ${activePlanConfig.maxBots})`}
                </option>
              )}
            </select>
            <ChevronDown className="w-4 h-4 text-gray-400 absolute right-3 top-3 pointer-events-none" />
          </div>
        </div>
        
        <nav className="flex-1 px-4 py-4 space-y-1.5 overflow-y-auto">
          {visibleNavigation.map((item) => {
            const isActive = activeTab === item.id;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                onClick={() => setActiveTab(item.id)}
                className={`w-full flex items-center space-x-3 px-3.5 py-2.5 rounded-xl transition-all duration-150 font-medium text-sm ${
                  isActive
                    ? "bg-indigo-50 dark:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 font-semibold"
                    : "text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-white"
                }`}
              >
                <Icon className={`w-4 h-4 ${isActive ? "text-indigo-600 dark:text-indigo-400" : "text-gray-400"}`} />
                <span>{item.name}</span>
              </button>
            );
          })}
        </nav>
        
        <div className="p-4 border-t border-gray-200 dark:border-gray-800">
          <div className="flex items-center justify-between px-2 py-1.5">
            <div className="flex items-center space-x-3 min-w-0">
              <div className="w-8 h-8 rounded-full bg-indigo-600 flex items-center justify-center text-white font-medium text-xs flex-shrink-0">
                {(fullName || user?.email || "U").substring(0, 2).toUpperCase()}
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-sm font-medium text-gray-900 dark:text-white truncate">
                  {fullName || "User"}
                </span>
                <span className="text-xs text-gray-500 dark:text-gray-400 truncate">
                  {user?.email}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-1">
              <button
                onClick={toggleTheme}
                className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500 hover:text-indigo-500 transition-colors"
                title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
              >
                {theme === 'dark' ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
              </button>
              <button
                onClick={handleLogout}
                className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500 hover:text-rose-500 transition-colors"
                title="Sign Out"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div className="fixed inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setMobileMenuOpen(false)}></div>
          <div className="relative flex-1 flex flex-col max-w-xs w-full bg-white dark:bg-[#111] border-r border-gray-800 p-6">
            <div className="flex items-center justify-between mb-6">
              <span className="text-xl font-bold text-gray-900 dark:text-white">B.bot</span>
              <button onClick={() => setMobileMenuOpen(false)}>
                <X className="w-6 h-6 text-gray-400" />
              </button>
            </div>
            <nav className="flex-1 space-y-2">
              {visibleNavigation.map((item) => (
                <button
                  key={item.id}
                  onClick={() => {
                    setActiveTab(item.id);
                    setMobileMenuOpen(false);
                  }}
                  className={`w-full flex items-center space-x-3 px-4 py-3 rounded-xl text-left font-medium ${
                    activeTab === item.id ? "bg-indigo-600 text-white" : "text-gray-400"
                  }`}
                >
                  <item.icon className="w-5 h-5" />
                  <span>{item.name}</span>
                </button>
              ))}
            </nav>
          </div>
        </div>
      )}

      {/* Main Workspace Panel */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        
        {/* Mobile Navbar Header */}
        <header className="flex md:hidden items-center justify-between px-6 py-4 bg-white dark:bg-[#111] border-b border-gray-200 dark:border-gray-800 flex-shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center overflow-hidden">
              <img src="/logo-transparent.png" alt="B.bot Logo" className="w-full h-full object-cover" />
            </div>
            <span className="text-lg font-bold text-gray-900 dark:text-white">B.bot</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={toggleTheme}
              className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500 hover:text-indigo-500 transition-colors"
              title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
            >
              {theme === 'dark' ? <Sun className="w-5 h-5" /> : <Moon className="w-5 h-5" />}
            </button>
            <button onClick={() => setMobileMenuOpen(true)}>
              <Menu className="w-6 h-6 text-gray-400" />
            </button>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto">
          
          {/* ================================================================= */}
          {/* MODULE 1: DASHBOARD ANALYTICS & MULTI-BOT SELECTOR               */}
          {/* ================================================================= */}
          {activeTab === "overview" && (
            <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-8">
              <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-3">
                    Dashboard Overview
                    {currentBot && (
                      <span className="text-xs px-3 py-1 rounded-full bg-indigo-500/10 text-indigo-500 font-semibold border border-indigo-500/20">
                        {currentBot.name}
                      </span>
                    )}
                  </h1>
                  <p className="text-gray-500 dark:text-gray-400 mt-1 text-sm">
                    Live analytics derived directly from Supabase chat logs & sessions.
                  </p>
                </div>
                <button
                  onClick={() => currentBotId && loadAnalytics(currentBotId)}
                  className="inline-flex items-center px-4 py-2 rounded-xl text-sm font-medium border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111] hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors shadow-sm cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 mr-2 ${loadingAnalytics ? "animate-spin text-indigo-500" : "text-gray-400"}`} />
                  Refresh Live Data
                </button>
              </header>

              {/* Stat Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">
                <div 
                  onClick={() => setActiveTab("logs")}
                  className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm hover:border-indigo-500/50 hover:shadow-md transition-all cursor-pointer group"
                >
                  <div className="flex items-center justify-between mb-4">
                    <div className="w-12 h-12 rounded-xl bg-indigo-500/10 flex items-center justify-center group-hover:bg-indigo-500/20 transition-colors">
                      <MessageSquareText className="w-6 h-6 text-indigo-500" />
                    </div>
                    <span className="text-xs font-semibold text-emerald-500 bg-emerald-500/10 px-2 py-1 rounded-full">Live</span>
                  </div>
                  <h3 className="text-gray-500 dark:text-gray-400 text-xs font-semibold uppercase tracking-wider">Total Conversations</h3>
                  <div className="mt-2 text-3xl font-bold text-gray-900 dark:text-white">
                    {analytics.totalConversations}
                  </div>
                </div>

                <div 
                  onClick={() => setActiveTab("logs")}
                  className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm hover:border-purple-500/50 hover:shadow-md transition-all cursor-pointer group"
                >
                  <div className="flex items-center justify-between mb-4">
                    <div className="w-12 h-12 rounded-xl bg-purple-500/10 flex items-center justify-center group-hover:bg-purple-500/20 transition-colors">
                      <Activity className="w-6 h-6 text-purple-500" />
                    </div>
                    <span className="text-xs font-semibold text-emerald-500 bg-emerald-500/10 px-2 py-1 rounded-full">Live</span>
                  </div>
                  <h3 className="text-gray-500 dark:text-gray-400 text-xs font-semibold uppercase tracking-wider">Total Messages</h3>
                  <div className="mt-2 text-3xl font-bold text-gray-900 dark:text-white">
                    {analytics.totalMessages}
                  </div>
                </div>

                <div 
                  onClick={() => {
                    setLogSearchQuery("");
                    // Select first session that has status needs_human or priority if any
                    const handoffSess = chatSessions.find(s => s.priority || s.status === "needs_human");
                    if (handoffSess) {
                      setSelectedSessionId(handoffSess.id);
                    }
                    setActiveTab("logs");
                  }}
                  className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm hover:border-rose-500/50 hover:shadow-md transition-all cursor-pointer group"
                >
                  <div className="flex items-center justify-between mb-4">
                    <div className="w-12 h-12 rounded-xl bg-rose-500/10 flex items-center justify-center group-hover:bg-rose-500/20 transition-colors">
                      <ShieldAlert className="w-6 h-6 text-rose-500" />
                    </div>
                    <span className="text-xs font-semibold text-rose-500 bg-rose-500/10 px-2 py-1 rounded-full">Priority</span>
                  </div>
                  <h3 className="text-gray-500 dark:text-gray-400 text-xs font-semibold uppercase tracking-wider">Human Handoffs</h3>
                  <div className="mt-2 text-3xl font-bold text-rose-600 dark:text-rose-400">
                    {analytics.handoffCount}
                  </div>
                </div>

                {!agentOnly && (
                <div className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm">
                  <div className="flex items-center justify-between mb-4">
                    <div className="w-12 h-12 rounded-xl bg-emerald-500/10 flex items-center justify-center">
                      <TrendingUp className="w-6 h-6 text-emerald-500" />
                    </div>
                    <span className="text-xs font-semibold text-indigo-500 bg-indigo-500/10 px-2 py-1 rounded-full uppercase">
                      {userPlan || 'Try It'} Plan
                    </span>
                  </div>
                  <h3 className="text-gray-500 dark:text-gray-400 text-xs font-semibold uppercase tracking-wider">Plan Limits & Quotas</h3>
                  <div className="mt-4 space-y-3">
                    <div>
                      <div className="flex justify-between text-xs font-semibold mb-1">
                        <span className="text-gray-600 dark:text-gray-400">Monthly Messages</span>
                        <span className="text-gray-900 dark:text-white">{analytics.totalMessages} / {activePlanConfig.maxMessages.toLocaleString()}</span>
                      </div>
                      <div className="w-full h-2 bg-gray-100 dark:bg-gray-800 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-indigo-500 rounded-full transition-all duration-300"
                          style={{ width: `${Math.min(100, Math.round((analytics.totalMessages / activePlanConfig.maxMessages) * 100))}%` }}
                        />
                      </div>
                    </div>

                    <div>
                      <div className="flex justify-between text-xs font-semibold mb-1">
                        <span className="text-gray-600 dark:text-gray-400">Knowledge Pages</span>
                        <span className="text-gray-900 dark:text-white">Indexed / {activePlanConfig.maxPages.toLocaleString()} max</span>
                      </div>
                      <div className="w-full h-2 bg-gray-100 dark:bg-gray-800 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 rounded-full transition-all duration-300"
                          style={{ width: `${Math.min(100, Math.round((bots.length * 10 / activePlanConfig.maxPages) * 100))}%` }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
                )}
              </div>

              {/* ── Graph Row: 4 Mini Sparkline Cards ──────────────────────── */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-5">
                <SparklineCard
                  title="Live Sessions"
                  gradientId="gradLive"
                  strokeColor="#6366f1"
                  data={analytics.liveSessionsHistory}
                  emptyLabel="No session data"
                />
                <SparklineCard
                  title="Conversations / Day"
                  gradientId="gradConversations"
                  strokeColor="#8b5cf6"
                  data={analytics.conversationsHistory}
                  emptyLabel="No conversation data"
                />
                <SparklineCard
                  title="Messages / Day"
                  gradientId="gradMessages"
                  strokeColor="#6366f1"
                  data={analytics.messagesHistory}
                  emptyLabel="No message data"
                />
                <SparklineCard
                  title="Human Handoffs"
                  gradientId="gradHandoffs"
                  strokeColor="#f43f5e"
                  data={analytics.handoffsHistory}
                  emptyLabel="No handoff data"
                />
              </div>

              {/* ── Graph 5: Full-Width Main Area Chart ────────────────────── */}
              <div className="bg-[#0d0d14] rounded-2xl border border-gray-800/60 shadow-lg overflow-hidden">
                <div className="px-6 pt-6 pb-2 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h2 className="text-base font-semibold text-white">Message Volume &amp; Session Activity</h2>
                    <p className="text-xs text-gray-500 mt-0.5">Daily messages and conversations over full history</p>
                  </div>
                  <div className="flex items-center gap-4 text-xs text-gray-400">
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block w-3 h-0.5 rounded-full bg-indigo-500" />
                      Messages
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span className="inline-block w-3 h-0.5 rounded-full bg-purple-400" />
                      Conversations
                    </span>
                  </div>
                </div>
                {analytics.messageVolumeHistory.length === 0 ? (
                  <div className="min-h-[350px] flex items-center justify-center text-gray-500 text-sm">
                    No chat activity recorded yet. Deploy your assistant widget to begin tracking volume.
                  </div>
                ) : (
                  <div className="px-2 pb-6">
                    <ResponsiveContainer width="100%" height={350}>
                      <AreaChart
                        data={analytics.messageVolumeHistory}
                        margin={{ top: 16, right: 20, left: 0, bottom: 0 }}
                      >
                        <defs>
                          <linearGradient id="mainGradMessages" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="#6366f1" stopOpacity={0.45} />
                            <stop offset="100%" stopColor="#6366f1" stopOpacity={0} />
                          </linearGradient>
                          <linearGradient id="mainGradConversations" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="#a78bfa" stopOpacity={0.3} />
                            <stop offset="100%" stopColor="#a78bfa" stopOpacity={0} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="#1f2037" vertical={false} />
                        <XAxis
                          dataKey="date"
                          tick={{ fill: "#6b7280", fontSize: 11 }}
                          tickLine={false}
                          axisLine={false}
                          tickFormatter={(v: string) => safeFormatDate(v, { month: "short", day: "numeric" })}
                          interval="preserveStartEnd"
                          minTickGap={40}
                        />
                        <YAxis
                          tick={{ fill: "#6b7280", fontSize: 11 }}
                          tickLine={false}
                          axisLine={false}
                          width={36}
                        />
                        <Tooltip
                          contentStyle={{
                            backgroundColor: "#16161f",
                            border: "1px solid #2d2d3d",
                            borderRadius: "10px",
                            fontSize: "12px",
                            color: "#e2e8f0",
                          }}
                          labelFormatter={(v: string) =>
                            safeFormatDate(v, { weekday: "short", month: "short", day: "numeric" })
                          }
                          cursor={{ stroke: "#6366f1", strokeWidth: 1, strokeDasharray: "4 4" }}
                        />
                        <Area
                          type="monotone"
                          dataKey="messages"
                          stroke="#6366f1"
                          strokeWidth={2}
                          fill="url(#mainGradMessages)"
                          dot={false}
                          activeDot={{ r: 4, fill: "#6366f1", stroke: "#0d0d14", strokeWidth: 2 }}
                        />
                        <Area
                          type="monotone"
                          dataKey="conversations"
                          stroke="#a78bfa"
                          strokeWidth={1.5}
                          fill="url(#mainGradConversations)"
                          dot={false}
                          activeDot={{ r: 3, fill: "#a78bfa", stroke: "#0d0d14", strokeWidth: 2 }}
                        />
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                )}
              </div>

            </div>
          )}
          
          {/* MODULE 2: ASSISTANT CONFIGURATION TAB (Factory Settings)         */}
          {activeTab === "factory" && (
            <div className="p-6 md:p-8 max-w-6xl mx-auto space-y-8">
              <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Assistant Factory</h1>
                  <p className="text-gray-500 dark:text-gray-400 mt-1 text-sm">
                    Manage all your AI assistants, copy bot IDs, or configure instructions.
                  </p>
                </div>
                <div className="flex items-center gap-3">
                  <button
                    disabled={isMaxBotsReached}
                    onClick={() => setShowCreateModal(true)}
                    className="inline-flex items-center px-4 py-2.5 rounded-xl text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 disabled:bg-gray-500/40 disabled:cursor-not-allowed transition-colors shadow-sm cursor-pointer"
                  >
                    <Plus className="w-4 h-4 mr-2" />
                    {isMaxBotsReached ? `Limit Reached (${ownedBots.length}/${activePlanConfig.maxBots})` : `+ Create New Bot (Max ${activePlanConfig.maxBots})`}
                  </button>
                  <button
                    onClick={() => {
                      if (!currentBot) return;
                      if (window.confirm(`Are you sure you want to delete "${currentBot.name}"? This action is irreversible.`)) {
                        setShowDeleteModal(true);
                      }
                    }}
                    className="inline-flex items-center px-4 py-2.5 rounded-xl text-sm font-semibold text-rose-600 dark:text-rose-400 bg-rose-500/10 border border-rose-500/20 hover:bg-rose-500/20 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4 mr-2" />
                    Delete Assistant
                  </button>
                </div>
              </header>

              {/* Multi-Bot Management Table View */}
              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm overflow-hidden">
                <div className="p-5 border-b border-gray-100 dark:border-gray-800/80 flex items-center justify-between">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                    <Bot className="w-5 h-5 text-indigo-500" />
                    Your AI Assistants ({ownedBots.length} / {activePlanConfig.maxBots})
                  </h2>
                </div>

                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-gray-50 dark:bg-gray-900/60 text-xs font-semibold text-gray-400 uppercase tracking-wider border-b border-gray-100 dark:border-gray-800">
                      <tr>
                        <th className="py-3.5 px-6">Assistant Name</th>
                        <th className="py-3.5 px-6">Bot ID</th>
                        <th className="py-3.5 px-6">Status / Synced</th>
                        <th className="py-3.5 px-6">Target Website Knowledge Source</th>
                        <th className="py-3.5 px-6 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-gray-800/60">
                      {ownedBots.map((b) => {
                        const isActive = b.id === currentBotId;
                        const isCopied = copiedBotId === b.id;
                        const isSynced = b.system_prompt && b.system_prompt.trim().length > 0;
                        const truncatedId = `${b.id.slice(0, 6)}...${b.id.slice(-4)}`;
                        return (
                          <tr key={b.id} className={`hover:bg-gray-50/50 dark:hover:bg-gray-900/30 transition-colors ${isActive ? "bg-indigo-50/30 dark:bg-indigo-500/5" : ""}`}>
                            <td className="py-4 px-6 font-semibold text-gray-900 dark:text-white">
                              <div className="flex items-center space-x-3">
                                <div className="w-8 h-8 rounded-lg bg-indigo-500/10 flex items-center justify-center text-indigo-500 font-bold">
                                  <Bot className="w-4 h-4" />
                                </div>
                                <div className="flex flex-col">
                                  <span>{b.name || "Unnamed Bot"}</span>
                                  {isActive && (
                                    <span className="text-[10px] text-emerald-500 font-semibold">Active Selected</span>
                                  )}
                                </div>
                              </div>
                            </td>
                            <td className="py-4 px-6 text-gray-600 dark:text-gray-300 font-mono text-xs">
                              <div className="flex items-center space-x-2">
                                <span>{truncatedId}</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    navigator.clipboard.writeText(b.id);
                                    setCopiedBotId(b.id);
                                    setTimeout(() => setCopiedBotId(null), 2000);
                                  }}
                                  className="text-gray-400 hover:text-indigo-500 transition-colors cursor-pointer"
                                  title="Copy Bot ID"
                                >
                                  {isCopied ? (
                                    <span className="text-[10px] text-emerald-500 font-semibold flex items-center gap-0.5">
                                      <Check className="w-3 h-3" /> Copied!
                                    </span>
                                  ) : (
                                    <Copy className="w-3.5 h-3.5" />
                                  )}
                                </button>
                              </div>
                            </td>
                            <td className="py-4 px-6">
                              {isSynced ? (
                                <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
                                  ● Synced
                                </span>
                              ) : (
                                <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-500 border border-amber-500/20">
                                  ● Configuring
                                </span>
                              )}
                            </td>
                            <td className="py-4 px-6 text-gray-600 dark:text-gray-300 font-mono text-xs">
                              {b.website_url || "No target website specified"}
                            </td>
                            <td className="py-4 px-6 text-right">
                              <div className="flex items-center justify-end gap-2">
                                <button
                                  onClick={() => {
                                    setCurrentBotId(b.id);
                                    setActiveTab("settings");
                                  }}
                                  className="inline-flex items-center px-4 py-2 rounded-xl text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 transition-colors shadow-sm cursor-pointer"
                                >
                                  <Settings className="w-3.5 h-3.5 mr-1.5" />
                                  Configure
                                </button>
                                <button
                                  onClick={async () => {
                                    if (!window.confirm(`Are you sure you want to delete "${b.name}"? This action is irreversible.`)) return;
                                    try {
                                      const res = await fetch(`/api/bots/${b.id}`, { method: "DELETE" });
                                      const data = await res.json();
                                      if (!res.ok || data.error) {
                                        alert("Deletion failed: " + (data.error || res.statusText));
                                      } else {
                                        const remaining = bots.filter((bot) => bot.id !== b.id);
                                        setBots(remaining);
                                        if (currentBotId === b.id) {
                                          const next = remaining[0] ?? null;
                                          setCurrentBotId(next?.id ?? "");
                                          setCurrentBot(next);
                                        }
                                      }
                                    } catch (err) {
                                      console.error("Failed to delete bot:", err);
                                    }
                                  }}
                                  className="inline-flex items-center px-3 py-2 rounded-xl text-xs font-bold text-rose-500 bg-rose-500/10 border border-rose-500/20 hover:bg-rose-500/20 transition-colors cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>


            </div>
          )}

          {/* ================================================================= */}
          {/* MODULE 3: DEDICATED DESIGN TAB                                   */}
          {/* ================================================================= */}
          {activeTab === "design" && (
            <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-8">
              <header>
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Design Assistant Widget</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1 text-sm">
                  Customize theme colors, avatars, and launcher styles with a real-time live preview.
                </p>
              </header>

              {designSaveMessage && (
                <div className={`p-4 rounded-xl text-sm text-center font-medium ${
                  designSaveMessage.type === "success" 
                    ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400" 
                    : "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                }`}>
                  {designSaveMessage.text}
                </div>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
                
                {/* Configuration Panel */}
                <form onSubmit={handleSaveDesign} className="lg:col-span-7 bg-white dark:bg-[#111] p-6 md:p-8 rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm space-y-6">
                  
                  {/* Primary Color Picker */}
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Primary Theme Color (HEX)
                    </label>
                    <div className="flex items-center gap-3">
                      <input
                        type="color"
                        value={designForm.primary_color}
                        onChange={(e) => setDesignForm({ ...designForm, primary_color: e.target.value })}
                        className="w-12 h-12 rounded-xl border-none cursor-pointer bg-transparent"
                      />
                      <input
                        type="text"
                        value={designForm.primary_color}
                        onChange={(e) => setDesignForm({ ...designForm, primary_color: e.target.value })}
                        className="flex-1 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Bubble Color Picker */}
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Bot Bubble Color (HEX)
                    </label>
                    <div className="flex items-center gap-3">
                      <input
                        type="color"
                        value={designForm.bubble_color}
                        onChange={(e) => setDesignForm({ ...designForm, bubble_color: e.target.value })}
                        className="w-12 h-12 rounded-xl border-none cursor-pointer bg-transparent"
                      />
                      <input
                        type="text"
                        value={designForm.bubble_color}
                        onChange={(e) => setDesignForm({ ...designForm, bubble_color: e.target.value })}
                        className="flex-1 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Chat Window Background Color Picker */}
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Chat Window Background (HEX)
                    </label>
                    <div className="flex items-center gap-3">
                      <input
                        type="color"
                        value={designForm.container_background}
                        onChange={(e) => setDesignForm({ ...designForm, container_background: e.target.value })}
                        className="w-12 h-12 rounded-xl border-none cursor-pointer bg-transparent"
                      />
                      <input
                        type="text"
                        value={designForm.container_background}
                        onChange={(e) => setDesignForm({ ...designForm, container_background: e.target.value })}
                        className="flex-1 px-4 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm font-mono focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                      />
                    </div>
                  </div>

                  {/* Logo / Avatar Upload */}
                  <div>
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Custom Logo / Avatar Image
                    </label>
                    
                    {designForm.logo_url ? (
                      <div className="flex items-center gap-4 p-4 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/50">
                        <img 
                          src={designForm.logo_url} 
                          alt="Avatar Preview" 
                          className="w-16 h-16 rounded-full object-cover border border-indigo-500/30" 
                        />
                        <div className="flex flex-col gap-2">
                          <label className="inline-flex items-center justify-center px-4 py-2 rounded-xl text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-700 transition-colors shadow-sm cursor-pointer">
                            <Upload className="w-3.5 h-3.5 mr-1.5" />
                            Upload New
                            <input 
                              type="file" 
                              accept="image/*" 
                              onChange={handleAvatarUpload} 
                              className="hidden" 
                            />
                          </label>
                          <button
                            type="button"
                            onClick={() => setDesignForm({ ...designForm, logo_url: "" })}
                            className="inline-flex items-center justify-center px-4 py-2 rounded-xl text-xs font-semibold text-gray-700 dark:text-gray-300 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer"
                          >
                            Remove Avatar
                          </button>
                        </div>
                      </div>
                    ) : (
                      <label className="flex flex-col items-center justify-center w-full h-32 px-4 border-2 border-dashed border-gray-300 dark:border-gray-700 rounded-xl bg-gray-50 dark:bg-gray-900/50 hover:bg-gray-100 dark:hover:bg-gray-900 cursor-pointer transition-all duration-150 group">
                        <div className="flex flex-col items-center justify-center pt-5 pb-6">
                          <Upload className="w-8 h-8 text-gray-400 group-hover:text-indigo-500 transition-colors mb-2" />
                          <p className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                            Click to upload avatar
                          </p>
                          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                            PNG, JPG up to 2MB
                          </p>
                        </div>
                        <input 
                          type="file" 
                          accept="image/*" 
                          onChange={handleAvatarUpload} 
                          className="hidden" 
                        />
                      </label>
                    )}
                  </div>

                  {/* Plan Gated Remove Branding Toggle */}
                  <div className="pt-2 border-t border-gray-100 dark:border-gray-800 relative">
                    {!activePlanConfig.canRemoveBranding && (
                      <div className="absolute inset-0 z-10 backdrop-blur-[2px] bg-white/40 dark:bg-black/40 rounded-xl flex items-center justify-center p-3">
                        <div className="flex items-center gap-2 bg-slate-900/90 text-white px-4 py-2 rounded-xl shadow-xl text-xs font-semibold">
                          <span>🔒 Upgrade to Apex Plan to Remove Branding</span>
                        </div>
                      </div>
                    )}
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-gray-900 dark:text-white">Remove &quot;Powered by B.bot&quot; Branding</span>
                          {activePlanConfig.canRemoveBranding ? (
                            <span className="text-[10px] bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 font-bold px-2 py-0.5 rounded-full">APEX UNLOCKED</span>
                          ) : (
                            <span className="text-[10px] bg-amber-500/10 text-amber-500 border border-amber-500/20 font-bold px-2 py-0.5 rounded-full">APEX PLAN ONLY</span>
                          )}
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                          Hide the branding badge at the bottom of your embedded widget.
                        </p>
                      </div>

                      <button
                        type="button"
                        disabled={!activePlanConfig.canRemoveBranding}
                        onClick={() => setDesignForm({ ...designForm, remove_branding: !designForm.remove_branding })}
                        className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                          designForm.remove_branding ? "bg-indigo-600" : "bg-gray-200 dark:bg-gray-800"
                        } ${!activePlanConfig.canRemoveBranding ? "opacity-40 cursor-not-allowed" : ""}`}
                      >
                        <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          designForm.remove_branding ? "translate-x-5" : "translate-x-0"
                        }`} />
                      </button>
                    </div>
                  </div>

                  <div className="pt-4 flex justify-end">
                    <button
                      type="submit"
                      disabled={savingDesign}
                      className="inline-flex items-center justify-center px-6 py-3 rounded-xl font-semibold text-sm text-white bg-indigo-600 hover:bg-indigo-700 transition-colors shadow-md shadow-indigo-500/20 disabled:opacity-50 cursor-pointer"
                    >
                      {savingDesign ? (
                        <>
                          <RefreshCw className="w-4 h-4 mr-2 animate-spin" />
                          Saving Design...
                        </>
                      ) : (
                        "Save Design Settings"
                      )}
                    </button>
                  </div>
                </form>

                {/* Real-time Live Preview Widget */}
                <div className="lg:col-span-5 flex flex-col items-center">
                  <div className="w-full bg-white dark:bg-[#111] p-4 rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-lg min-h-[540px] flex flex-col justify-between">
                    <div className="text-xs font-semibold uppercase tracking-wider text-gray-400 mb-3 text-center flex items-center justify-center gap-2">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                      Live Widget Visual Preview
                    </div>

                    {previewIsOpen ? (
                      /* Simulated Widget Window */
                      <div className="w-full rounded-2xl overflow-hidden border border-gray-200 dark:border-gray-800 shadow-xl flex flex-col h-[480px]">
                        {/* Header */}
                        <div
                          style={{ backgroundColor: designForm.primary_color }}
                          className="p-4 text-white font-semibold flex items-center justify-between transition-colors duration-200"
                        >
                          <div className="flex items-center space-x-3">
                            {designForm.logo_url ? (
                              <img src={designForm.logo_url} alt="Avatar" className="w-7 h-7 rounded-full object-cover border border-white/50" />
                            ) : (
                              <div className="w-2.5 h-2.5 rounded-full bg-emerald-400 border border-white" />
                            )}
                            <span className="text-sm font-semibold">{currentBot?.name || "B.bot Assistant"}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => setPreviewIsOpen(false)}
                            className="p-1 rounded-full hover:bg-white/20 transition-colors cursor-pointer"
                            title="Collapse widget preview"
                          >
                            <X className="w-4 h-4 text-white opacity-90" />
                          </button>
                        </div>

                        {/* Messages area with custom window background */}
                        <div
                          style={{ backgroundColor: designForm.container_background || "#ffffff" }}
                          className="flex-1 p-4 space-y-3 overflow-y-auto"
                        >
                          <div className="flex justify-start">
                            <div
                              style={{ backgroundColor: designForm.bubble_color }}
                              className="max-w-[80%] p-3 rounded-2xl rounded-bl-xs text-xs text-gray-800 shadow-sm border border-black/5"
                            >
                              Hello! How can I assist you today?
                            </div>
                          </div>

                          <div className="flex justify-end">
                            <div
                              style={{ backgroundColor: designForm.primary_color }}
                              className="max-w-[80%] p-3 rounded-2xl rounded-br-xs text-xs text-white shadow-sm"
                            >
                              Can I see your documentation and pricing?
                            </div>
                          </div>

                          <div className="flex justify-start">
                            <div
                              style={{ backgroundColor: designForm.bubble_color }}
                              className="max-w-[80%] p-3 rounded-2xl rounded-bl-xs text-xs text-gray-800 shadow-sm border border-black/5"
                            >
                              Of course! All plans include full AI features and Supabase integration.
                            </div>
                          </div>
                        </div>

                        {/* Branding Footer */}
                        {!designForm.remove_branding && (
                          <div
                            style={{ backgroundColor: designForm.container_background || "#ffffff" }}
                            className="text-[11px] text-center text-gray-400 py-1 border-t border-black/10 font-medium"
                          >
                            <a
                              href="https://app.bbot.fawzxenon.com/"
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ color: "#94a3b8", textDecoration: "none", fontSize: "11px" }}
                            >
                              Powered by B.bot
                            </a>
                          </div>
                        )}

                        {/* Input Tray — bg inherits container_background for accurate theming */}
                        <div
                          style={{ backgroundColor: designForm.container_background || "#ffffff" }}
                          className="p-3 border-t border-black/10 flex gap-2 items-center"
                        >
                          <input
                            type="text"
                            disabled
                            placeholder="Type a message..."
                            style={{ backgroundColor: "color-mix(in srgb, currentColor 8%, transparent)" }}
                            className="flex-1 text-xs px-3 py-2 rounded-full outline-none bg-black/5 dark:bg-white/10 text-gray-600 dark:text-gray-300 placeholder:text-gray-400"
                          />
                          <button
                            type="button"
                            style={{ backgroundColor: designForm.primary_color }}
                            className="w-8 h-8 rounded-full text-white flex items-center justify-center shadow-md flex-shrink-0"
                          >
                            <SendIcon className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    ) : (
                      /* Closed State — click launcher to toggle open */
                      <div className="h-[480px] w-full flex flex-col items-center justify-end bg-gray-50 dark:bg-gray-900/40 rounded-2xl border border-dashed border-gray-200 dark:border-gray-800 p-6 relative">
                        <p className="text-xs text-gray-400 mb-6 text-center font-medium">
                          Chat window closed. Click the launcher to open the preview.
                        </p>
                        {/* Launcher fab — single onClick toggles state correctly */}
                        <button
                          type="button"
                          onClick={() => setPreviewIsOpen(true)}
                          style={{ backgroundColor: designForm.primary_color }}
                          className="w-14 h-14 rounded-full text-white flex items-center justify-center shadow-xl hover:scale-105 active:scale-95 transition-transform cursor-pointer"
                          title="Click to open widget preview"
                        >
                          <MessageSquare className="w-6 h-6 text-white" />
                        </button>
                      </div>
                    )}
                  </div>
                  {/* Toggle bar below preview — always visible, always works on first click */}
                  <button
                    type="button"
                    onClick={() => setPreviewIsOpen((v) => !v)}
                    className="mt-3 text-xs font-semibold text-indigo-500 hover:text-indigo-400 underline underline-offset-2 cursor-pointer"
                  >
                    {previewIsOpen ? "Collapse preview ↑" : "Expand preview ↓"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* MODULE 4: INTERACTION LOGS & PRIORITY HUMAN HANDOFF               */}
          {/* ================================================================= */}
          {activeTab === "logs" && (
            <div className="flex flex-col h-[calc(100vh-65px)] md:h-screen overflow-hidden">
              <header className="px-6 py-4 border-b border-gray-200 dark:border-gray-800 flex-shrink-0 bg-white dark:bg-[#0a0a0a] flex items-center justify-between">
                <div>
                  <h1 className="text-xl font-bold text-gray-900 dark:text-white">Interaction Logs</h1>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    Live chat sessions with priority human handoff tagging.
                  </p>
                  {missingDeepLink && !chatSessions.some((s) => s.id === missingDeepLink) && (
                    <div className="mt-2 inline-flex items-center gap-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 text-[11px] px-2.5 py-1">
                      That conversation is no longer available — showing the most recent one instead.
                      <button
                        onClick={() => setMissingDeepLink("")}
                        className="font-semibold underline cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                  )}
                </div>
                <button
                  onClick={() => currentBotId && loadLogs(currentBotId)}
                  className="px-3 py-1.5 rounded-lg text-xs border border-gray-200 dark:border-gray-700 flex items-center gap-1.5 hover:bg-gray-100 dark:hover:bg-gray-800 cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loadingLogs ? "animate-spin text-indigo-500" : ""}`} />
                  Refresh Logs
                </button>
              </header>

              <div className="flex-1 flex overflow-hidden">
                
                {/* Session Sidebar List */}
                <div className="w-full md:w-80 border-r border-gray-200 dark:border-gray-800 flex flex-col bg-white dark:bg-[#0a0a0a]">
                  <div className="p-3 border-b border-gray-200 dark:border-gray-800">
                    <div className="relative">
                      <Search className="w-4 h-4 text-gray-400 absolute left-3 top-2.5" />
                      <input
                        type="text"
                        value={logSearchQuery}
                        onChange={(e) => setLogSearchQuery(e.target.value)}
                        placeholder="Search logs..."
                        className="w-full pl-9 pr-3 py-1.5 rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-xs focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="flex-1 overflow-y-auto">
                    {filteredSessions.length === 0 ? (
                      <div className="p-6 text-center text-xs text-gray-400">
                        No chat sessions recorded yet for this assistant.
                      </div>
                    ) : (
                      filteredSessions.map((session) => {
                        const isSelected = session.id === selectedSessionId;
                        const isPriority = session.priority || session.status === "needs_human";

                        return (
                          <button
                            key={session.id}
                            onClick={() => setSelectedSessionId(session.id)}
                            className={`w-full p-4 border-b border-gray-100 dark:border-gray-800/60 text-left transition-all relative ${
                              isSelected
                                ? "bg-indigo-50 dark:bg-indigo-500/10 border-l-4 border-l-indigo-600"
                                : "hover:bg-gray-50 dark:hover:bg-gray-900/50"
                            }`}
                          >
                            <div className="flex justify-between items-start mb-1">
                              <span className="font-semibold text-xs text-gray-900 dark:text-white truncate max-w-[140px]">
                                {session.visitor}
                              </span>
                              <span className="text-[10px] text-gray-400">
                                {new Date(session.last_message_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                              </span>
                            </div>

                            {/* Priority Handoff Badge */}
                            {isPriority && (
                              <div className="inline-flex items-center gap-1 bg-rose-500/10 text-rose-500 border border-rose-500/20 text-[10px] font-bold px-2 py-0.5 rounded-md my-1 animate-pulse">
                                <AlertTriangle className="w-3 h-3" />
                                NEEDS HUMAN
                              </div>
                            )}

                            {session.user_email && (
                              <div className="text-[11px] text-indigo-400 flex items-center gap-1 mt-0.5 truncate">
                                <Mail className="w-3 h-3" />
                                {session.user_email}
                              </div>
                            )}

                            <div className="text-[11px] text-gray-500 dark:text-gray-400 mt-1 truncate">
                              {session.messages[session.messages.length - 1]?.message_text || "No messages"}
                            </div>
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Read-only Message Transcript */}
                <div className="hidden md:flex flex-1 flex-col bg-gray-50 dark:bg-[#111] overflow-hidden">
                  {loadingLogs ? (
                    <div className="flex-1 flex items-center justify-center">
                      <div className="flex flex-col items-center gap-3">
                        <div className="w-8 h-8 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                        <p className="text-xs text-gray-400">Loading messages…</p>
                      </div>
                    </div>
                  ) : selectedLogSession ? (
                    <>
                      {/* Session info header — read-only */}
                      <div className="p-4 bg-white dark:bg-[#0a0a0a] border-b border-gray-200 dark:border-gray-800 flex items-center gap-3 flex-shrink-0">
                        <div className="w-9 h-9 rounded-full bg-indigo-500/10 flex items-center justify-center text-indigo-500 font-bold text-xs flex-shrink-0">
                          {selectedLogSession.visitor.slice(0, 2).toUpperCase()}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                              {selectedLogSession.visitor}
                            </h3>
                            {(selectedLogSession.priority || selectedLogSession.status === "needs_human") && (
                              <span className="bg-rose-500/10 text-rose-500 border border-rose-500/20 text-[10px] font-bold px-2 py-0.5 rounded-full whitespace-nowrap">
                                PRIORITY HANDOFF
                              </span>
                            )}
                          </div>
                          {selectedLogSession.user_email && (
                            <p className="text-xs text-indigo-500 font-medium truncate">
                              {selectedLogSession.user_email}
                            </p>
                          )}
                        </div>
                        <span className="text-[10px] text-gray-400 flex-shrink-0">
                          {selectedLogSession.messages.length} message{selectedLogSession.messages.length !== 1 ? "s" : ""}
                        </span>
                        <button
                          onClick={() => setSessionStatus(
                            selectedLogSession.status === "human_takeover" ? "active" : "human_takeover"
                          )}
                          disabled={sessionStatusSaving}
                          title={selectedLogSession.status === "human_takeover"
                            ? "Let the AI assistant answer again"
                            : "Pause the AI assistant for this conversation"}
                          className={`flex-shrink-0 px-3 py-1.5 rounded-lg text-[11px] font-semibold border transition-colors cursor-pointer disabled:opacity-50 ${
                            selectedLogSession.status === "human_takeover"
                              ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
                              : "border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                          }`}
                        >
                          {sessionStatusSaving
                            ? "Working…"
                            : selectedLogSession.status === "human_takeover"
                              ? "Resume AI assistant"
                              : "Pause AI, take over"}
                        </button>
                      </div>

                      {/* Linked handoff request — full issue text, never truncated */}
                      {activeSessionHandoff && (
                        <div className="p-4 bg-white dark:bg-[#0a0a0a] border-b border-gray-200 dark:border-gray-800 flex-shrink-0 space-y-2">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-rose-500">
                              <ShieldAlert className="w-3.5 h-3.5" />
                              Human handoff request
                            </span>
                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                              activeSessionHandoff.status === "resolved"
                                ? "bg-emerald-500/10 text-emerald-500 border-emerald-500/20"
                                : "bg-amber-500/10 text-amber-500 border-amber-500/20"
                            }`}>
                              {activeSessionHandoff.status === "resolved" ? "Resolved" : "Pending"}
                            </span>
                            <span className="text-[10px] text-gray-400 ml-auto font-mono">
                              {new Date(activeSessionHandoff.created_at).toLocaleString()}
                            </span>
                          </div>
                          <div className="text-xs text-gray-700 dark:text-gray-300 flex flex-wrap gap-x-4 gap-y-1">
                            <span>
                              <span className="text-gray-400">Name: </span>
                              {activeSessionHandoff.name || "—"}
                            </span>
                            <span>
                              <span className="text-gray-400">Email: </span>
                              {activeSessionHandoff.email || "—"}
                            </span>
                          </div>
                          <div className="text-xs text-gray-900 dark:text-gray-100 bg-gray-50 dark:bg-gray-900/60 border border-gray-100 dark:border-gray-800 rounded-lg p-3 whitespace-pre-wrap break-words max-h-48 overflow-y-auto">
                            {activeSessionHandoff.user_query || "No issue description was provided."}
                          </div>
                        </div>
                      )}

                      {/* Message transcript */}
                      <div className="flex-1 overflow-y-auto p-6 space-y-4">
                        {selectedLogSession.messages.length === 0 ? (
                          <div className="flex flex-col items-center justify-center h-full gap-2 text-gray-400">
                            <MessageSquare className="w-8 h-8 opacity-30" />
                            <p className="text-sm">No messages yet.</p>
                            <p className="text-xs text-gray-500">Messages will appear here once the visitor starts chatting.</p>
                          </div>
                        ) : (
                          selectedLogSession.messages.map((m) => {
                            const isUser = m.sender === "user";
                            const isAgent = m.sender === "agent";
                            const displayText = m.message_text || "";
                            return (
                              <div key={m.id} className={`flex ${isUser ? "justify-end" : "justify-start"}`}>
                                <div className={`max-w-[75%] p-3.5 rounded-2xl text-xs leading-relaxed shadow-sm ${
                                  isUser
                                    ? "bg-indigo-600 text-white rounded-br-xs"
                                    : isAgent
                                    ? "bg-emerald-500/10 text-gray-900 dark:text-gray-100 rounded-bl-xs border border-emerald-500/20"
                                    : "bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 rounded-bl-xs border border-gray-100 dark:border-gray-700"
                                }`}>
                                  {!isUser && (
                                    <span className={`block text-[9px] font-semibold mb-1 ${isAgent ? "text-emerald-500" : "text-indigo-400"}`}>
                                      {isAgent ? "Agent" : "Bot"}
                                    </span>
                                  )}
                                  {isUser || isAgent ? (
                                    <p className="whitespace-pre-wrap break-words">{displayText}</p>
                                  ) : (
                                    <div className="prose prose-xs dark:prose-invert max-w-none break-words [&_p]:my-1 [&_p:last-child]:mb-0 [&_ul]:my-1 [&_ol]:my-1 [&_li]:my-0 [&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-xs [&_code]:bg-black/10 [&_code]:px-1 [&_code]:rounded [&_pre]:bg-black/10 [&_pre]:rounded [&_pre]:p-2 [&_pre]:text-xs [&_table]:text-xs [&_th]:border [&_th]:border-gray-300 [&_th]:dark:border-gray-600 [&_td]:border [&_td]:border-gray-300 [&_td]:dark:border-gray-600 [&_th]:px-2 [&_td]:px-2">
                                      <ReactMarkdown remarkPlugins={[remarkGfm]}>{displayText}</ReactMarkdown>
                                    </div>
                                  )}
                                  <span className="text-[9px] opacity-60 mt-1 block text-right">
                                    {new Date(m.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                                  </span>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>

                      {/* Agent reply — stores to this session and pauses the AI */}
                      <div className="p-4 bg-white dark:bg-[#0a0a0a] border-t border-gray-200 dark:border-gray-800 flex-shrink-0">
                        {agentReplyError && (
                          <div className="mb-2 text-xs text-rose-500" role="alert">{agentReplyError}</div>
                        )}
                        <div className="flex items-end gap-2">
                          <textarea
                            value={agentReply}
                            onChange={(e) => setAgentReply(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                submitAgentReply();
                              }
                            }}
                            rows={2}
                            maxLength={4000}
                            placeholder="Reply as an agent — the visitor sees this in their chat…"
                            className="flex-1 resize-none rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-3 py-2 text-xs focus:outline-none"
                          />
                          <button
                            onClick={submitAgentReply}
                            disabled={agentReplySending || !agentReply.trim()}
                            className="px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                          >
                            {agentReplySending ? "Sending…" : "Send reply"}
                          </button>
                        </div>
                        <p className="text-[10px] text-gray-400 mt-1.5">
                          {selectedLogSession.status === "human_takeover"
                            ? "The AI assistant is paused for this conversation. Replies reach the visitor's open chat within a few seconds."
                            : "Sending a reply pauses the AI assistant for this conversation. Replies reach the visitor's open chat within a few seconds."}
                        </p>
                      </div>
                    </>
                  ) : (
                    <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">
                      Select a session to view its transcript.
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ================================================================= */}
          {/* MODULE 5: HUMAN HANDOFFS / LEADS TAB                             */}
          {/* ================================================================= */}
          {activeTab === "leads" && (
            <div className="p-6 md:p-8 max-w-7xl mx-auto space-y-8">
              <header className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-3">
                    Human Handoffs / Leads
                  </h1>
                  <p className="text-gray-500 dark:text-gray-400 mt-1 text-sm">
                    Review and manage contact leads and priority human handoff requests. Click a row to read the full
                    issue, or open its conversation.
                  </p>
                </div>
                <button
                  onClick={() => currentBotId && loadLeads(currentBotId)}
                  className="inline-flex items-center px-4 py-2 rounded-xl text-sm font-medium border border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111] hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors shadow-sm cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 mr-2 ${loadingLeads ? "animate-spin text-indigo-500" : "text-gray-400"}`} />
                  Refresh Leads
                </button>
              </header>

              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm overflow-hidden">
                <div className="p-5 border-b border-gray-100 dark:border-gray-800/80 flex items-center justify-between">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                    <ShieldAlert className="w-5 h-5 text-indigo-500" />
                    Captured Leads &amp; Handoff Requests ({leads.length})
                  </h2>
                </div>

                {loadingLeads ? (
                  <div className="p-12 text-center text-sm text-gray-500">
                    <div className="w-8 h-8 border-2 border-indigo-500 border-t-transparent rounded-full animate-spin mx-auto mb-4" />
                    Loading leads data...
                  </div>
                ) : leads.length === 0 ? (
                  <div className="p-12 text-center text-sm text-gray-500">
                    No leads or human handoff requests captured yet.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-gray-50 dark:bg-gray-900/60 text-xs font-semibold text-gray-400 uppercase tracking-wider border-b border-gray-100 dark:border-gray-800">
                        <tr>
                          <th className="py-3.5 px-6">Date/Time</th>
                          <th className="py-3.5 px-6">Customer Email</th>
                          <th className="py-3.5 px-6">Name</th>
                          <th className="py-3.5 px-6">User Query</th>
                          <th className="py-3.5 px-6">Status</th>
                          <th className="py-3.5 px-6 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 dark:divide-gray-800/60">
                        {leads.map((lead) => {
                          const formattedDate = new Date(lead.created_at).toLocaleString();
                          const isResolved = lead.status === 'resolved';
                          const isExpanded = expandedLeadId === lead.id;

                          return (
                            <Fragment key={lead.id}>
                            <tr
                              onClick={() => setExpandedLeadId(isExpanded ? "" : lead.id)}
                              className={`cursor-pointer transition-colors hover:bg-gray-50/50 dark:hover:bg-gray-900/30 ${
                                isExpanded ? "bg-gray-50/60 dark:bg-gray-900/40" : ""
                              }`}
                            >
                              <td className="py-4 px-6 text-gray-500 dark:text-gray-400 font-mono text-xs whitespace-nowrap">
                                {formattedDate}
                              </td>
                              <td className="py-4 px-6 font-semibold text-gray-900 dark:text-white">
                                {lead.email || (
                                  <span className="text-gray-400 font-normal italic">No email provided</span>
                                )}
                              </td>
                              <td className="py-4 px-6 text-gray-700 dark:text-gray-300">
                                {lead.name || (
                                  <span className="text-gray-400 italic">No name provided</span>
                                )}
                              </td>
                              <td className="py-4 px-6 text-gray-600 dark:text-gray-300 max-w-xs truncate" title={lead.user_query || ""}>
                                {lead.user_query || (
                                  <span className="text-gray-400 italic">No query provided</span>
                                )}
                              </td>
                              <td className="py-4 px-6">
                                {isResolved ? (
                                  <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">
                                    Resolved
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-500 border border-amber-500/20">
                                    Pending
                                  </span>
                                )}
                              </td>
                              <td className="py-4 px-6 text-right whitespace-nowrap">
                                <button
                                  onClick={(e) => { e.stopPropagation(); openHandoffConversation(lead); }}
                                  className={`inline-flex items-center px-3.5 py-1.5 mr-2 rounded-xl text-xs font-semibold transition-colors cursor-pointer border ${
                                    lead.session_id
                                      ? "border-indigo-500/20 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 hover:bg-indigo-500/20"
                                      : "border-gray-200 dark:border-gray-700 text-gray-400"
                                  }`}
                                >
                                  <MessageSquare className="w-3.5 h-3.5 mr-1.5" />
                                  Open conversation
                                </button>
                                <button
                                  onClick={(e) => { e.stopPropagation(); handleToggleLeadStatus(lead.id, lead.status); }}
                                  className={`inline-flex items-center px-3.5 py-1.5 rounded-xl text-xs font-semibold transition-colors cursor-pointer border ${
                                    isResolved
                                      ? "border-gray-200 dark:border-gray-700 bg-white dark:bg-[#111] text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800"
                                      : "border-emerald-500/20 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
                                  }`}
                                >
                                  {isResolved ? "Mark Pending" : "Mark Resolved"}
                                </button>
                              </td>
                            </tr>
                            <tr className={isExpanded ? "" : "hidden"}>
                              <td colSpan={6} className="px-6 pb-5 pt-1 bg-gray-50/60 dark:bg-gray-900/40">
                                <div className="space-y-2">
                                  <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400">
                                    Full issue as submitted
                                  </div>
                                  <div className="text-sm text-gray-800 dark:text-gray-200 whitespace-pre-wrap break-words bg-white dark:bg-[#0a0a0a] border border-gray-100 dark:border-gray-800 rounded-xl p-4 max-h-96 overflow-y-auto">
                                    {lead.user_query || "No issue description was provided."}
                                  </div>
                                  <div className="text-[11px] text-gray-400 flex flex-wrap gap-x-4 gap-y-1">
                                    <span>Submitted: {formattedDate}</span>
                                    {lead.session_id && (
                                      <span className="font-mono">Session: {lead.session_id}</span>
                                    )}
                                  </div>
                                </div>
                              </td>
                            </tr>
                            </Fragment>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Settings & Account Tabs */}
          {activeTab === "settings" && (
            <div className="p-6 md:p-8 max-w-4xl mx-auto space-y-8">
              <header>
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Deployment Settings</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1 text-sm">Configure advanced AI options and embed code snippet.</p>
              </header>

              <form onSubmit={handleSaveFactory} className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm p-6 space-y-6">
                <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-2">Assistant Configuration & Instructions</h2>
                
                {factorySaveMessage && (
                  <div className={`p-4 rounded-xl text-sm text-center font-medium ${
                    factorySaveMessage.type === "success" 
                      ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400" 
                      : "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                  }`}>
                    {factorySaveMessage.text}
                  </div>
                )}

                {/* Assistant Name */}
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Assistant Name
                  </label>
                  <input
                    type="text"
                    required
                    value={factoryForm.name}
                    onChange={(e) => setFactoryForm({ ...factoryForm, name: e.target.value })}
                    className="w-full px-4 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                  />
                </div>

                {/* Custom System Prompt */}
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Custom System Prompt (Instructions)
                  </label>
                  <textarea
                    rows={4}
                    value={factoryForm.system_prompt}
                    onChange={(e) => setFactoryForm({ ...factoryForm, system_prompt: e.target.value })}
                    placeholder="e.g., You are a friendly customer service assistant for ACME Corp..."
                    className="w-full px-4 py-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none leading-relaxed"
                  />
                </div>

                {/* Custom Fallback Response */}
                <div>
                  <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                    Custom Fallback Response
                  </label>
                  <input
                    type="text"
                    value={factoryForm.fallback_response}
                    onChange={(e) => setFactoryForm({ ...factoryForm, fallback_response: e.target.value })}
                    placeholder="I'm sorry, I don't have that information."
                    className="w-full px-4 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
                  />
                </div>

                <div className="pt-2 border-t border-gray-100 dark:border-gray-800/80">
                  <h3 className="text-sm font-semibold text-gray-900 dark:text-white mb-4">Advanced Model Parameters</h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                    <div>
                      <div className="flex justify-between items-center mb-2">
                        <label className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                          Temperature (Creativity): <span className="text-indigo-500">{factoryForm.temperature}</span>
                        </label>
                        <span className="text-xs text-gray-400">0.0 (Precise) to 1.0 (Creative)</span>
                      </div>
                      <input
                        type="range"
                        min="0.0"
                        max="1.0"
                        step="0.05"
                        value={factoryForm.temperature}
                        onChange={(e) => setFactoryForm({ ...factoryForm, temperature: parseFloat(e.target.value) })}
                        className="w-full accent-indigo-600 cursor-pointer h-2 bg-gray-200 dark:bg-gray-700 rounded-lg"
                      />
                    </div>

                    <div>
                      <div className="flex justify-between items-center mb-2">
                        <label className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                          Confidence Threshold: <span className="text-indigo-500">{factoryForm.confidence_threshold}</span>
                        </label>
                      </div>
                      <input
                        type="range"
                        min="0.1"
                        max="0.9"
                        step="0.05"
                        value={factoryForm.confidence_threshold}
                        onChange={(e) => setFactoryForm({ ...factoryForm, confidence_threshold: parseFloat(e.target.value) })}
                        className="w-full accent-indigo-600 cursor-pointer h-2 bg-gray-200 dark:bg-gray-700 rounded-lg"
                      />
                    </div>
                  </div>
                </div>

                <div className="pt-2 flex justify-end">
                  <button
                    type="submit"
                    disabled={savingFactory}
                    className="inline-flex items-center justify-center px-6 py-2.5 rounded-xl font-semibold text-sm text-white bg-indigo-600 hover:bg-indigo-700 transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
                  >
                    {savingFactory ? "Saving Instructions..." : "Save Configuration & Instructions"}
                  </button>
                </div>
              </form>

              {/* ── Web Scraper Card ─────────────────────────────── */}
              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm p-6 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <h2 className="text-lg font-semibold text-gray-900 dark:text-white flex items-center gap-2">
                      <Link2 className="w-5 h-5 text-indigo-500" />
                      Website Knowledge Source
                    </h2>
                    <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                      Enter a URL to crawl — B.bot will scrape up to 10 subpages and index them as searchable chunks for your assistant.
                    </p>
                  </div>
                  {currentBot?.website_url && (
                    <span className="flex-shrink-0 text-[11px] font-semibold text-emerald-500 bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-1 rounded-full whitespace-nowrap">
                      ● Synced
                    </span>
                  )}
                </div>

                {/* Current synced URL pill */}
                {currentBot?.website_url && (
                  <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-gray-50 dark:bg-gray-900/60 border border-gray-200 dark:border-gray-700 text-xs font-mono text-gray-500 dark:text-gray-400">
                    <Link2 className="w-3.5 h-3.5 text-indigo-400 flex-shrink-0" />
                    <span className="truncate">{currentBot.website_url}</span>
                    <span className="ml-auto flex-shrink-0 text-[10px] text-gray-400">currently indexed</span>
                  </div>
                )}

                {/* Scrape result toast */}
                {scrapeMessage && (
                  <div className={`p-3.5 rounded-xl text-sm font-medium flex items-start gap-2.5 ${
                    scrapeMessage.type === "success"
                      ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400"
                      : "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                  }`}>
                    {scrapeMessage.type === "success" ? (
                      <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" />
                    )}
                    {scrapeMessage.text}
                  </div>
                )}

                <form onSubmit={handleScrapeWebsite} className="flex flex-col sm:flex-row gap-3 items-end">
                  <div className="flex-1 w-full">
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Website URL to Crawl
                    </label>
                    <div className="relative">
                      <Link2 className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                      <input
                        id="scrape-url-input"
                        type="url"
                        value={scrapeUrl}
                        onChange={(e) => setScrapeUrl(e.target.value)}
                        placeholder={currentBot?.website_url || "https://yourwebsite.com"}
                        disabled={scraping}
                        className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none disabled:opacity-60 transition"
                      />
                    </div>
                  </div>
                  <button
                    type="submit"
                    id="scrape-submit-btn"
                    disabled={scraping || (!scrapeUrl.trim() && !currentBot?.website_url)}
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 h-[42px] rounded-xl font-semibold text-sm text-white bg-indigo-600 hover:bg-indigo-700 active:scale-95 transition-all shadow-sm shadow-indigo-500/20 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer w-full sm:w-auto flex-shrink-0"
                  >
                    {scraping ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        Crawling subpages…
                      </>
                    ) : (
                      <>
                        <Database className="w-4 h-4" />
                        Start Crawling
                      </>
                    )}
                  </button>
                </form>

                {/* Crawl progress indicator */}
                {scraping && (
                  <div className="flex items-center gap-3 px-4 py-3 rounded-xl bg-indigo-500/5 border border-indigo-500/20 text-indigo-400 text-xs font-medium animate-pulse">
                    <RefreshCw className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                    Fetching pages, stripping noise, and chunking content — this may take 15–30 seconds…
                  </div>
                )}
              </div>

              {/* ── Knowledge & Training Card ─────────────────────── */}
              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm p-6 space-y-4">
                <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-2">Knowledge & Training</h2>
                <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
                  Upload PDF, TXT, or CSV files to train your assistant with custom knowledge.
                </p>

                {uploadMessage && (
                  <div className={`p-4 rounded-xl text-sm text-center font-medium mb-4 ${
                    uploadMessage.type === "success" 
                      ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400" 
                      : "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                  }`}>
                    {uploadMessage.text}
                  </div>
                )}

                <form onSubmit={handleUploadKnowledge} className="flex flex-col md:flex-row gap-4 items-end">
                  <div className="flex-1 w-full">
                    <label className="block text-sm font-semibold text-gray-700 dark:text-gray-300 mb-2">
                      Upload Training File
                    </label>
                    <input
                      type="file"
                      accept=".txt,.pdf,.csv"
                      onChange={(e) => setUploadFile(e.target.files ? e.target.files[0] : null)}
                      className="w-full px-4 py-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none file:mr-4 file:py-2 file:px-4 file:rounded-full file:border-0 file:text-sm file:font-semibold file:bg-indigo-50 file:text-indigo-600 hover:file:bg-indigo-100"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={!uploadFile || uploading}
                    className="inline-flex items-center justify-center px-6 py-2.5 h-[42px] rounded-xl font-semibold text-sm text-white bg-indigo-600 hover:bg-indigo-700 transition-colors shadow-sm disabled:opacity-50 cursor-pointer w-full md:w-auto"
                  >
                    {uploading ? "Uploading..." : "Upload & Train"}
                  </button>
                </form>
              </div>

              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h2 className="text-lg font-semibold text-gray-900 dark:text-white">HTML Script Embed Code</h2>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Paste this snippet into your HTML right before the closing &lt;/body&gt; tag.</p>
                  </div>
                  <button
                    onClick={() => {
                      const snippet = `<script>\n  window.BBotConfig = { botId: "${currentBotId || 'YOUR_BOT_ID'}" };\n</script>\n<script src="https://app.bbot.fawzxenon.com/widget.js" async></script>`;
                      navigator.clipboard.writeText(snippet);
                      setCopiedCode(true);
                      setTimeout(() => setCopiedCode(false), 2000);
                    }}
                    className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-semibold text-indigo-600 bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-500/20 cursor-pointer"
                  >
                    {copiedCode ? <Check className="w-3.5 h-3.5 mr-1" /> : <Copy className="w-3.5 h-3.5 mr-1" />}
                    {copiedCode ? "Copied!" : "Copy Script"}
                  </button>
                </div>
                <div className="p-4 bg-slate-900 rounded-xl font-mono text-xs text-emerald-400 overflow-x-auto whitespace-pre">
                  <code>
{`<script>
  window.BBotConfig = { botId: "${currentBotId || 'YOUR_BOT_ID'}" };
</script>
<script src="https://app.bbot.fawzxenon.com/widget.js" async></script>`}
                  </code>
                </div>
              </div>
            </div>
          )}

          {/* ── Account Settings Tab ── */}
          {activeTab === "account" && (
            <div className="space-y-6">
              <div>
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Account Settings</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Manage your personal information and account preferences.</p>
              </div>

              {/* Personal Information Card */}
              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm">
                <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 dark:border-gray-800/80">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/10 flex items-center justify-center">
                      <User className="w-4.5 h-4.5 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-gray-900 dark:text-white">Personal Information</h2>
                      <p className="text-xs text-gray-500 dark:text-gray-400">Update your name, contact, and business details.</p>
                    </div>
                  </div>
                  {!profileEditing && (
                    <button
                      onClick={() => setProfileEditing(true)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-500/20 hover:bg-indigo-100 dark:hover:bg-indigo-500/20 transition-colors cursor-pointer"
                    >
                      <Pen className="w-3.5 h-3.5" />
                      Edit
                    </button>
                  )}
                </div>

                <div className="p-6">
                  {profileMessage && (
                    <div className={`mb-5 p-3.5 rounded-xl text-sm font-medium ${
                      profileMessage.type === "success"
                        ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400"
                        : "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                    }`}>
                      {profileMessage.text}
                    </div>
                  )}

                  {profileEditing ? (
                    <form onSubmit={handleSaveProfile} className="space-y-5">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                        {/* Full Name */}
                        <div>
                          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                            Full name <span className="text-rose-400">*</span>
                          </label>
                          <input
                            type="text"
                            required
                            maxLength={200}
                            value={profileForm.full_name}
                            onChange={(e) => setProfileForm((f) => ({ ...f, full_name: e.target.value }))}
                            placeholder="John Doe"
                            className="w-full px-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/80 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        </div>

                        {/* Phone */}
                        <div>
                          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                            Phone number
                          </label>
                          <div className="relative">
                            <Phone className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                            <input
                              type="tel"
                              maxLength={30}
                              value={profileForm.phone}
                              onChange={(e) => setProfileForm((f) => ({ ...f, phone: e.target.value }))}
                              placeholder="+1 (555) 000-0000"
                              className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/80 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            />
                          </div>
                        </div>

                        {/* Company */}
                        <div>
                          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                            Company / Business
                          </label>
                          <div className="relative">
                            <Building2 className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                            <input
                              type="text"
                              maxLength={200}
                              value={profileForm.company}
                              onChange={(e) => setProfileForm((f) => ({ ...f, company: e.target.value }))}
                              placeholder="Acme Inc."
                              className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/80 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            />
                          </div>
                        </div>

                        {/* Job Title */}
                        <div>
                          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                            Job title / Role
                          </label>
                          <div className="relative">
                            <Briefcase className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                            <input
                              type="text"
                              maxLength={200}
                              value={profileForm.job_title}
                              onChange={(e) => setProfileForm((f) => ({ ...f, job_title: e.target.value }))}
                              placeholder="Product Manager"
                              className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/80 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            />
                          </div>
                        </div>

                        {/* Country */}
                        <div>
                          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                            Country
                          </label>
                          <div className="relative">
                            <Globe className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                            <input
                              type="text"
                              maxLength={100}
                              value={profileForm.country}
                              onChange={(e) => setProfileForm((f) => ({ ...f, country: e.target.value }))}
                              placeholder="United States"
                              className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/80 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            />
                          </div>
                        </div>

                        {/* Email (read-only) */}
                        <div>
                          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                            Email address
                          </label>
                          <div className="relative">
                            <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                            <input
                              type="email"
                              value={profileEmail}
                              disabled
                              className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-100 dark:bg-gray-800/50 text-gray-500 dark:text-gray-500 text-sm cursor-not-allowed"
                            />
                          </div>
                          <p className="text-xs text-gray-400 dark:text-gray-500 mt-1">Email is managed by your sign-in provider and cannot be changed here.</p>
                        </div>
                      </div>

                      {/* Actions */}
                      <div className="flex items-center gap-3 pt-2">
                        <button
                          type="submit"
                          disabled={profileSaving}
                          className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          {profileSaving ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" />
                              Saving…
                            </>
                          ) : (
                            <>
                              <Save className="w-4 h-4" />
                              Save Changes
                            </>
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={handleCancelProfileEdit}
                          disabled={profileSaving}
                          className="px-5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-400 text-sm font-semibold hover:bg-gray-50 dark:hover:bg-gray-800/50 transition-colors disabled:opacity-50 cursor-pointer"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    /* Read-only view */
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Full name</p>
                        <p className="text-sm text-gray-900 dark:text-white">{profileForm.full_name || "—"}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Phone number</p>
                        <p className="text-sm text-gray-900 dark:text-white">{profileForm.phone || "—"}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Company / Business</p>
                        <p className="text-sm text-gray-900 dark:text-white">{profileForm.company || "—"}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Job title / Role</p>
                        <p className="text-sm text-gray-900 dark:text-white">{profileForm.job_title || "—"}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Country</p>
                        <p className="text-sm text-gray-900 dark:text-white">{profileForm.country || "—"}</p>
                      </div>
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wide mb-1">Email address</p>
                        <p className="text-sm text-gray-900 dark:text-white">{profileEmail || "—"}</p>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Team Members Card (owner only) */}
              {!agentOnly && (
                <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm">
                  <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100 dark:border-gray-800/80">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/10 flex items-center justify-center">
                        <Users className="w-4.5 h-4.5 text-indigo-600 dark:text-indigo-400" />
                      </div>
                      <div>
                        <h2 className="text-base font-semibold text-gray-900 dark:text-white">Team Members</h2>
                        <p className="text-xs text-gray-500 dark:text-gray-400">Add agents to view conversations, reply, and handle leads. We email nothing: each agent gets a password you send them yourself. Agents cannot change bot settings or manage the team.</p>
                      </div>
                    </div>
                  </div>

                  <div className="p-6 space-y-5">
                    {teamMessage && (
                      <div className={`p-3.5 rounded-xl text-sm font-medium ${
                        teamMessage.type === "success"
                          ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400"
                          : "bg-rose-500/10 border border-rose-500/30 text-rose-400"
                      }`}>
                        {teamMessage.text}
                      </div>
                    )}

                    {credential && (
                      <div className="rounded-xl border border-indigo-500/40 bg-indigo-50 dark:bg-indigo-500/10 p-4 space-y-3">
                        <div className="flex items-center justify-between gap-3">
                          <p className="text-sm font-semibold text-gray-900 dark:text-white">
                            Sign-in details for {credential.email}
                          </p>
                          <button
                            type="button"
                            onClick={handleCopyCredential}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold text-indigo-600 dark:text-indigo-400 bg-white dark:bg-gray-900/60 border border-indigo-500/30 hover:bg-indigo-100 dark:hover:bg-indigo-500/20 transition-colors cursor-pointer"
                          >
                            {credentialCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                            {credentialCopied ? "Copied" : "Copy"}
                          </button>
                        </div>
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            readOnly
                            value={credential.email}
                            onFocus={(e) => e.target.select()}
                            className="flex-1 px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-900 dark:text-white text-sm font-mono focus:outline-none"
                          />
                          <input
                            readOnly
                            value={credential.password}
                            onFocus={(e) => e.target.select()}
                            className="flex-1 px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-gray-900 dark:text-white text-sm font-mono tracking-wide focus:outline-none"
                          />
                        </div>
                        <p className="text-xs text-gray-600 dark:text-gray-400 leading-relaxed">
                          Send these to your teammate yourself — nothing is emailed. This password is only shown once and we can&apos;t
                          retrieve it later, so use Reset password if it gets lost.
                        </p>
                        <button
                          type="button"
                          onClick={() => { setCredential(null); setCredentialCopied(false); }}
                          className="text-xs font-semibold text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors cursor-pointer"
                        >
                          Done
                        </button>
                      </div>
                    )}

                    <form onSubmit={handleInviteMember} className="flex flex-col sm:flex-row gap-3">
                      <div className="relative flex-1">
                        <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
                        <input
                          type="email"
                          required
                          value={inviteEmail}
                          onChange={(e) => setInviteEmail(e.target.value)}
                          placeholder="teammate@company.com"
                          className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/80 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={inviting}
                        className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                      >
                        {inviting ? <Loader2 className="w-4 h-4 animate-spin" /> : <UserPlus className="w-4 h-4" />}
                        {inviting ? "Creating…" : "Add as Agent"}
                      </button>
                    </form>

                    {teamLoading && teamMembers === null ? (
                      <div className="flex items-center justify-center py-8 text-gray-400">
                        <Loader2 className="w-5 h-5 animate-spin mr-2" />
                        Loading team members…
                      </div>
                    ) : teamMembers && teamMembers.length > 0 ? (
                      <div className="overflow-x-auto rounded-xl border border-gray-100 dark:border-gray-800">
                        <table className="w-full text-left text-sm">
                          <thead className="bg-gray-50 dark:bg-gray-900/60 text-xs font-semibold text-gray-400 uppercase tracking-wider border-b border-gray-100 dark:border-gray-800">
                            <tr>
                              <th className="py-3 px-4">Email</th>
                              <th className="py-3 px-4">Role</th>
                              <th className="py-3 px-4">Status</th>
                              <th className="py-3 px-4">Invited</th>
                              <th className="py-3 px-4 text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-gray-100 dark:divide-gray-800/60">
                            {teamMembers.map((m) => (
                              <tr key={m.id} className="hover:bg-gray-50/50 dark:hover:bg-gray-900/30 transition-colors">
                                <td className="py-3.5 px-4 font-medium text-gray-900 dark:text-white">{m.email}</td>
                                <td className="py-3.5 px-4">
                                  <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-indigo-500/10 text-indigo-500 border border-indigo-500/20 capitalize">
                                    {m.role}
                                  </span>
                                </td>
                                <td className="py-3.5 px-4">
                                  {m.status === "accepted" && (
                                    <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-500 border border-emerald-500/20">Active</span>
                                  )}
                                  {m.status === "pending" && (
                                    <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-500 border border-amber-500/20">Pending invite</span>
                                  )}
                                  {m.status === "revoked" && (
                                    <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-500/10 text-rose-500 border border-rose-500/20">Revoked</span>
                                  )}
                                </td>
                                <td className="py-3.5 px-4 text-gray-500 dark:text-gray-400 text-xs">
                                  {m.invited_at ? safeFormatDate(m.invited_at.slice(0, 10), { month: "short", day: "numeric", year: "numeric" }) : "—"}
                                </td>
                                <td className="py-3.5 px-4 text-right">
                                  {m.status !== "revoked" ? (
                                    <div className="inline-flex items-center gap-2">
                                      <button
                                        onClick={() => handleResetMemberPassword(m)}
                                        disabled={resettingMemberId === m.id}
                                        className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-bold text-indigo-500 bg-indigo-500/10 border border-indigo-500/20 hover:bg-indigo-500/20 transition-colors disabled:opacity-50 cursor-pointer"
                                      >
                                        {resettingMemberId === m.id ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Pen className="w-3.5 h-3.5 mr-1" />}
                                        Reset password
                                      </button>
                                      <button
                                        onClick={() => handleRemoveMember(m)}
                                        className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-bold text-rose-500 bg-rose-500/10 border border-rose-500/20 hover:bg-rose-500/20 transition-colors cursor-pointer"
                                      >
                                        <Trash2 className="w-3.5 h-3.5 mr-1" />
                                        Remove
                                      </button>
                                    </div>
                                  ) : (
                                    <button
                                      onClick={() => handleReaddMember(m)}
                                      disabled={resettingMemberId === m.id}
                                      className="inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-bold text-indigo-500 bg-indigo-500/10 border border-indigo-500/20 hover:bg-indigo-500/20 transition-colors disabled:opacity-50 cursor-pointer"
                                    >
                                      {resettingMemberId === m.id ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <UserPlus className="w-3.5 h-3.5 mr-1" />}
                                      Re-add with new password
                                    </button>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="text-sm text-gray-500 dark:text-gray-400 py-2">No team members yet. Add a teammate above to give them Agent access and a password.</p>
                    )}
                  </div>
                </div>
              )}

              {/* Agent access notice (invited members only) */}
              {agentOnly && (
                <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm p-6">
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-indigo-50 dark:bg-indigo-500/10 flex items-center justify-center">
                      <ShieldAlert className="w-4.5 h-4.5 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div>
                      <h2 className="text-base font-semibold text-gray-900 dark:text-white">Agent Access</h2>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        You are signed in as an invited Agent. You can view conversations, reply to visitors, and handle leads.
                        Bot settings, knowledge, and team management are controlled by the workspace owner.
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {/* Subscription & Billing (owner only) */}
              {!agentOnly && (
                <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800/80 shadow-sm p-6 space-y-6">
                  <div className="flex items-center justify-between">
                    <div>
                      <h2 className="text-base font-semibold text-gray-900 dark:text-white">Subscription & Billing</h2>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">Manage your plan and billing details.</p>
                    </div>
                  </div>

                  {/* Current plan */}
                  <div className="p-4 rounded-xl border border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-[#0b0b0b]">
                    <div className="flex items-center justify-between">
                      <div>
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Current Plan</p>
                        <p className="text-lg font-bold text-gray-900 dark:text-white mt-0.5">
                          {(userPlan || "free").toUpperCase()}
                        </p>
                      </div>
                      <div className="text-right">
                        <p className="text-xs font-medium text-gray-500 dark:text-gray-400">Status</p>
                        <p className={`text-sm font-semibold mt-0.5 ${
                          subscriptionInfo.status === "active" ? "text-emerald-500" :
                          "text-gray-400"
                        }`}>
                          {subscriptionInfo.status === "active" ? "Active" :
                           subscriptionInfo.status === "paused" ? "Payment on hold" :
                           subscriptionInfo.status === "cancelled" ? "Cancels at period end" :
                           subscriptionInfo.status}
                        </p>
                      </div>
                    </div>
                    {subscriptionInfo.current_period_end && (
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-3">
                        Current period ends {new Date(subscriptionInfo.current_period_end).toLocaleDateString()}
                      </p>
                    )}
                  </div>

                  {/* Plan cards */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Available Plans</p>
                      <div className="flex rounded-lg border border-gray-200 dark:border-gray-800 p-0.5">
                        {(["monthly", "annual"] as const).map((choice) => (
                          <button
                            key={choice}
                            onClick={() => setBillingCycleChoice(choice)}
                            className={`px-3 py-1 rounded-md text-xs font-semibold capitalize transition ${
                              billingCycleChoice === choice
                                ? "bg-indigo-600 text-white"
                                : "text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white"
                            }`}
                          >
                            {choice}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                      {([
                        { tier: "try_it", name: "Try It" },
                        { tier: "ascent", name: "Ascent" },
                        { tier: "starter", name: "Starter" },
                        { tier: "apex", name: "Apex" },
                      ] as { tier: PurchasablePlanTier; name: string }[]).map(({ tier, name }) => {
                        const limits = PLAN_CONFIGS[tier];
                        const pricing = PLAN_PRICING[tier];
                        const perMonth = billingCycleChoice === "annual" ? pricing.annualPerMonth : pricing.monthly;
                        const isCurrent = userPlan === tier;
                        const isDowngrade = planTierRank(tier) < planTierRank(userPlan);
                        return (
                          <div
                            key={tier}
                            className={`p-4 rounded-xl border ${
                              isCurrent
                                ? "border-indigo-500/50 bg-indigo-500/5"
                                : "border-gray-100 dark:border-gray-800 bg-gray-50/50 dark:bg-[#0b0b0b]"
                            }`}
                          >
                            <p className="text-sm font-bold text-gray-900 dark:text-white">{name}</p>
                            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                              {limits.maxBots} bots · {limits.maxPages.toLocaleString()} pages · {limits.maxMessages.toLocaleString()} msgs/mo
                            </p>
                            <div className="mt-3">
                              <span className="text-lg font-bold text-gray-900 dark:text-white">${perMonth % 1 === 0 ? perMonth : perMonth.toFixed(2)}</span>
                              <span className="text-xs text-gray-500 dark:text-gray-400">/mo</span>
                            </div>
                            <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">
                              {billingCycleChoice === "annual"
                                ? `$${pricing.annualTotal} billed once a year`
                                : "Billed monthly"}
                            </p>
                            <button
                              onClick={() => handleCheckout(tier, billingCycleChoice)}
                              disabled={isCurrent || isDowngrade || checkoutLoading}
                              className={`mt-3 w-full py-2 rounded-lg text-xs font-semibold transition ${
                                isCurrent || isDowngrade
                                  ? "bg-gray-200 dark:bg-gray-800 text-gray-400 cursor-not-allowed"
                                  : "bg-indigo-600 hover:bg-indigo-700 text-white"
                              }`}
                            >
                              {isCurrent
                                ? "Current Plan"
                                : isDowngrade
                                  ? "Contact support"
                                  : checkoutLoading
                                    ? "Loading..."
                                    : "Choose"}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                    <p className="text-[11px] text-gray-400 dark:text-gray-500">
                      Prices in USD. Changing to a lower plan is handled by support so you are not billed for two subscriptions at once.
                    </p>
                  </div>

                  {/* Billing history */}
                  {billingHistory.length > 0 && (
                    <div className="space-y-3">
                      <p className="text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">Billing History</p>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b border-gray-100 dark:border-gray-800">
                              <th className="text-left py-2 px-3 font-semibold text-gray-500 dark:text-gray-400">Date</th>
                              <th className="text-left py-2 px-3 font-semibold text-gray-500 dark:text-gray-400">Amount</th>
                              <th className="text-left py-2 px-3 font-semibold text-gray-500 dark:text-gray-400">Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {billingHistory.map((item, idx) => (
                              <tr key={idx} className="border-b border-gray-50 dark:border-gray-800/50">
                                <td className="py-2 px-3 text-gray-700 dark:text-gray-300">
                                  {new Date(item.created_at).toLocaleDateString()}
                                </td>
                                <td className="py-2 px-3 text-gray-700 dark:text-gray-300">
                                  {Number(item.amount) > 0
                                    ? formatMinorAmount(Number(item.amount), item.currency || "usd")
                                    : "—"}
                                </td>
                                <td className="py-2 px-3">
                                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                    item.status === "paid" ? "bg-emerald-500/10 text-emerald-500" : "bg-gray-500/10 text-gray-400"
                                  }`}>
                                    {item.status}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

        </div>
      </div>

      {/* Create New Bot Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm">
          <div className="bg-white dark:bg-[#111] max-w-md w-full p-6 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-2xl space-y-4">
            <h3 className="text-lg font-bold text-gray-900 dark:text-white">Create New Assistant</h3>
            {createBotError && (
              <div className="p-3 bg-rose-500/10 border border-rose-500/20 text-rose-500 text-xs rounded-xl font-medium">
                {createBotError}
              </div>
            )}
            <form onSubmit={handleCreateBot} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-gray-300 mb-1">Bot Name</label>
                <input
                  type="text"
                  required
                  value={newBotName}
                  onChange={(e) => setNewBotName(e.target.value)}
                  placeholder="e.g. Sales Assistant"
                  className="w-full px-3 py-2 rounded-xl border border-gray-700 bg-gray-900 text-white text-xs"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-300 mb-1">Target Website URL</label>
                <input
                  type="url"
                  required
                  value={newBotUrl}
                  onChange={(e) => setNewBotUrl(e.target.value)}
                  placeholder="https://example.com"
                  className="w-full px-3 py-2 rounded-xl border border-gray-700 bg-gray-900 text-white text-xs"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-4 py-2 rounded-xl border border-gray-700 text-xs font-semibold text-gray-400"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creatingBot}
                  className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold cursor-pointer"
                >
                  {creatingBot ? "Creating..." : "Create Bot"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Double-Confirmation Delete Bot Modal (Module 2) */}
      {showDeleteModal && currentBot && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm">
          <div className="bg-white dark:bg-[#111] max-w-md w-full p-6 rounded-2xl border border-rose-500/20 shadow-2xl space-y-4">
            <div className="flex items-center space-x-3 text-rose-500">
              <AlertTriangle className="w-6 h-6" />
              <h3 className="text-lg font-bold text-gray-900 dark:text-white">Delete Assistant Permanently?</h3>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              This action will permanently delete <strong className="text-white">{currentBot.name}</strong>, all associated interaction logs, chat history, and vector embeddings.
            </p>
            <p className="text-xs text-gray-400 font-semibold">
              Type <span className="text-rose-400 select-all font-mono">{currentBot.name}</span> below to confirm:
            </p>
            <input
              type="text"
              value={deleteConfirmInput}
              onChange={(e) => setDeleteConfirmInput(e.target.value)}
              placeholder={currentBot.name}
              className="w-full px-3 py-2 rounded-xl border border-rose-500/30 bg-gray-900 text-white text-xs focus:ring-2 focus:ring-rose-500 focus:outline-none"
            />
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => {
                  setShowDeleteModal(false);
                  setDeleteConfirmInput("");
                }}
                className="px-4 py-2 rounded-xl border border-gray-700 text-xs font-semibold text-gray-400"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleteConfirmInput.trim() !== currentBot.name || deletingBot}
                onClick={handleDeleteBot}
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold disabled:opacity-40 cursor-pointer"
              >
                {deletingBot ? "Deleting..." : "Permanently Delete"}
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}

// ── Safe date formatter (prevents "Invalid Date" on YYYY-MM-DD strings) ────
function safeFormatDate(
  raw: string,
  opts: Intl.DateTimeFormatOptions,
  locale = "en-US"
): string {
  if (!raw) return "";
  // Normalise: if it looks like YYYY-MM-DD append midnight UTC so the browser
  // doesn't treat it as local midnight which can shift the day by a full day.
  const normalised = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + "T00:00:00Z" : raw;
  const d = new Date(normalised);
  if (isNaN(d.getTime())) return raw; // fallback: show the raw string
  return d.toLocaleDateString(locale, opts);
}

// ── SparklineCard: mini area chart embedded in a stat card ──────────────────
interface SparklineCardProps {
  title: string;
  gradientId: string;
  strokeColor: string;
  data: { date: string; count: number }[];
  emptyLabel: string;
}

function SparklineCard({ title, gradientId, strokeColor, data, emptyLabel }: SparklineCardProps) {
  // Derive first and last date labels for the two end ticks
  const firstDate = data.length > 0 ? safeFormatDate(data[0].date, { month: "short", day: "numeric" }) : "";
  const lastDate  = data.length > 1 ? safeFormatDate(data[data.length - 1].date, { month: "short", day: "numeric" }) : "";

  return (
    <div className="bg-[#0d0d14] rounded-2xl border border-gray-800/60 shadow-sm p-4 flex flex-col gap-1">
      <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider">{title}</p>
      {data.length === 0 ? (
        <div className="h-24 flex items-center justify-center text-gray-600 text-[11px]">{emptyLabel}</div>
      ) : (
        <>
          <ResponsiveContainer width="100%" height={88}>
            <AreaChart data={data} margin={{ top: 4, right: 2, left: 0, bottom: 0 }}>
              <defs>
                <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor={strokeColor} stopOpacity={0.4} />
                  <stop offset="100%" stopColor={strokeColor} stopOpacity={0} />
                </linearGradient>
              </defs>
              {/* XAxis is hidden visually but must be present with dataKey="date"
                  so Recharts feeds the real date value to the Tooltip labelFormatter
                  instead of falling back to the numeric row index (which renders as
                  epoch-zero "Jan 1, 1970"). */}
              <XAxis
                dataKey="date"
                hide={true}
                tickFormatter={(v: string) => safeFormatDate(v, { month: "short", day: "numeric" })}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: "#16161f",
                  border: "1px solid #2d2d3d",
                  borderRadius: "8px",
                  fontSize: "11px",
                  color: "#e2e8f0",
                }}
                labelFormatter={(v: string) =>
                  safeFormatDate(v, { month: "short", day: "numeric" })
                }
                formatter={(value: number) => [value, "Count"]}
                cursor={{ stroke: strokeColor, strokeWidth: 1, strokeDasharray: "3 3" }}
              />
              <Area
                type="monotone"
                dataKey="count"
                stroke={strokeColor}
                strokeWidth={1.5}
                fill={`url(#${gradientId})`}
                dot={false}
                activeDot={{ r: 3, fill: strokeColor, strokeWidth: 0 }}
              />
            </AreaChart>
          </ResponsiveContainer>
          {/* Date range labels below the chart */}
          {(firstDate || lastDate) && (
            <div className="flex justify-between px-0.5">
              <span className="text-[10px] text-gray-600">{firstDate}</span>
              <span className="text-[10px] text-gray-600">{lastDate}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// Icon Helper
function SendIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" {...props}>
      <path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" />
    </svg>
  );
}
