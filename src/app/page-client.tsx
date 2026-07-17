"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/utils/supabase/client";
import type { User as SupabaseUser } from "@supabase/supabase-js";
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
  LogOut
} from "lucide-react";

// Types
type Tab = "overview" | "factory" | "logs" | "settings" | "account";

interface BotData {
  id: string;
  url: string;
  date: string;
  status: "Synced" | "Syncing..." | "Configuring" | "Active";
}

interface Message {
  id: string;
  sender: "visitor" | "assistant";
  text: string;
  time: string;
}

interface Session {
  id: string;
  visitor: string;
  time: string;
  messages: Message[];
}

export default function Dashboard() {
  const router = useRouter();
  const supabaseRef = useState(() => createClient())[0];

  // User details state
  const [user, setUser] = useState<SupabaseUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [fullName, setFullName] = useState("");
  const [dob, setDob] = useState("");
  const [updatingProfile, setUpdatingProfile] = useState(false);
  const [profileMessage, setProfileMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);

  // Global Layout/Navigation State
  const [activeTab, setActiveTab] = useState<Tab>("overview");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Assistant Factory State
  const [targetUrl, setTargetUrl] = useState("");
  const [bots, setBots] = useState<BotData[]>([
    { id: "bot_1a2b3c", url: "https://example.com/docs", date: "Oct 24, 2026", status: "Synced" },
    { id: "bot_9x8y7z", url: "https://shop.example.com", date: "Oct 23, 2026", status: "Syncing..." },
    { id: "bot_4f5g6h", url: "https://example.com/blog", date: "Oct 20, 2026", status: "Synced" },
  ]);

  // Interaction Logs State
  const [selectedSessionId, setSelectedSessionId] = useState("sess_1");
  const [chatSessions] = useState<Session[]>([
    {
      id: "sess_1",
      visitor: "Visitor 8492",
      time: "10 mins ago",
      messages: [
        { id: "m1", sender: "visitor", text: "Hello! I was wondering if you offer enterprise plans?", time: "10:42 AM" },
        { id: "m2", sender: "assistant", text: "Hello! Yes, we absolutely offer enterprise plans tailored to your specific needs. Our enterprise tier includes dedicated support, custom integrations, and volume pricing.", time: "10:42 AM" },
        { id: "m3", sender: "visitor", text: "Yes please, that would be great.", time: "10:43 AM" },
        { id: "m4", sender: "assistant", text: "Perfect! I have notified our sales team. Could you please provide your best contact email?", time: "10:43 AM" }
      ]
    },
    {
      id: "sess_2",
      visitor: "Visitor 8491",
      time: "1 hour ago",
      messages: [
        { id: "m5", sender: "visitor", text: "Does the widget support custom colors?", time: "9:15 AM" },
        { id: "m6", sender: "assistant", text: "Yes, you can fully customize the widget theme, position, and brand color directly from your Deployment Settings page.", time: "9:16 AM" }
      ]
    },
    {
      id: "sess_3",
      visitor: "Visitor 8490",
      time: "3 hours ago",
      messages: [
        { id: "m7", sender: "visitor", text: "How long does data synchronization take?", time: "7:30 AM" },
        { id: "m8", sender: "assistant", text: "Syncing depends on the website size, but typically takes between 2 to 5 minutes to scrape and index your knowledge base.", time: "7:31 AM" }
      ]
    }
  ]);

  // Deployment Settings State
  const [copied, setCopied] = useState(false);
  const [brandColor, setBrandColor] = useState("indigo");
  const [removeBranding, setRemoveBranding] = useState(true);

  useEffect(() => {
    let isMounted = true;

    async function checkUser() {
      try {
        const { data: { user } } = await supabaseRef.auth.getUser();
        if (!isMounted) return;

        if (!user) {
          router.push("/login");
          return;
        }
        setUser(user);
        setFullName(user.user_metadata?.full_name || "");
        setDob(user.user_metadata?.date_of_birth || "");

        // Fetch actual bots for this user from database
        const { data: dbBots, error: botsError } = await supabaseRef
          .from("bots")
          .select("*")
          .order("created_at", { ascending: false });

        if (!isMounted) return;

        if (!botsError && dbBots) {
          const mappedBots: BotData[] = dbBots.map((b: { id: string; website_url: string; created_at: string }) => ({
            id: b.id,
            url: b.website_url,
            date: new Date(b.created_at).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            }),
            status: "Active",
          }));
          setBots(mappedBots);
        }
      } catch (err) {
        console.error("Error loading user or bots:", err);
      } finally {
        if (isMounted) setLoading(false);
      }
    }
    checkUser();

    return () => {
      isMounted = false;
    };
  }, [router, supabaseRef]);

  const handleLogout = async () => {
    await supabaseRef.auth.signOut();
    router.push("/login");
  };

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setUpdatingProfile(true);
    setProfileMessage(null);
    try {
      const { error } = await supabaseRef.auth.updateUser({
        data: {
          full_name: fullName,
          date_of_birth: dob,
        }
      });
      if (error) throw error;
      setProfileMessage({ type: "success", text: "Profile updated successfully!" });
      
      // Update local state
      const { data: { user: updatedUser } } = await supabaseRef.auth.getUser();
      if (updatedUser) {
        setUser(updatedUser);
      }
    } catch (err) {
      const error = err as Error;
      setProfileMessage({ type: "error", text: error.message || "Failed to update profile." });
    } finally {
      setUpdatingProfile(false);
    }
  };

  // Handlers
  const handleSyncDataSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetUrl.trim()) return;

    console.log("Triggered Sync Data Source for URL:", targetUrl);
    
    // Simulate adding a bot dynamically and set initial state to Configuring
    const newBotId = crypto.randomUUID();
    const newBot: BotData = {
      id: newBotId,
      url: targetUrl,
      date: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }),
      status: "Configuring"
    };

    setBots([newBot, ...bots]);
    setTargetUrl("");

    try {
      // Make actual API call to backend
      const response = await fetch('/api/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ website_url: newBot.url, bot_id: newBot.id })
      });
      const data = await response.json();

      if (response.ok && data.success) {
        // Toggle the UI state from "Configuring" to "Synced" (or Active)
        setBots(currentBots => currentBots.map(b => b.id === newBot.id ? { ...b, status: "Active" } : b));
      } else {
        console.error("Failed to sync website:", data.error);
        setBots(currentBots => currentBots.map(b => b.id === newBot.id ? { ...b, status: "Syncing..." } : b));
      }
    } catch (err) {
      console.error("Network error while syncing data source:", err);
      setBots(currentBots => currentBots.map(b => b.id === newBot.id ? { ...b, status: "Syncing..." } : b));
    }
  };

  const handleCopyCode = () => {
    const embedCode = `<script>
  window.B_BOT_CONFIG = {
    clientId: "b_bot_1a2b3c4d",
    theme: "light",
    position: "bottom-right"
  };
</script>
<script src="https://cdn.b.bot/widget/v1.js" async defer></script>`;

    navigator.clipboard.writeText(embedCode);
    setCopied(true);
    console.log("Copied embed script snippet to clipboard.");
    setTimeout(() => setCopied(false), 2000);
  };

  const currentSession = chatSessions.find(s => s.id === selectedSessionId) || chatSessions[0];

  const navigation = [
    { id: "overview" as Tab, name: "Overview", icon: LayoutDashboard },
    { id: "factory" as Tab, name: "Assistant Factory", icon: Bot },
    { id: "logs" as Tab, name: "Interaction Logs", icon: MessageSquare },
    { id: "settings" as Tab, name: "Deployment Settings", icon: Settings },
    { id: "account" as Tab, name: "Account Settings", icon: User },
  ];

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-950 flex flex-col items-center justify-center p-4">
        <div className="flex flex-col items-center space-y-4">
          <div className="w-12 h-12 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
          <p className="text-gray-400 text-sm animate-pulse">Loading B.bot...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden bg-gray-50 dark:bg-[#0a0a0a] text-gray-900 dark:text-gray-100">
      
      {/* 1. Desktop Sidebar */}
      <aside className="hidden md:flex flex-col w-64 bg-white dark:bg-[#111] border-r border-gray-200 dark:border-gray-800 h-full flex-shrink-0">
        <div className="p-6 flex items-center space-x-3">
          <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center">
            <Bot className="w-5 h-5 text-white" />
          </div>
          <span className="text-xl font-bold text-gray-900 dark:text-white">B.bot</span>
        </div>
        
        <nav className="flex-1 px-4 space-y-1 overflow-y-auto">
          {navigation.map((item) => {
            const isActive = activeTab === item.id;
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                onClick={() => {
                  setActiveTab(item.id);
                  console.log(`Switched to tab: ${item.name}`);
                }}
                className={`w-full flex items-center space-x-3 px-3 py-2.5 rounded-lg transition-all duration-200 group font-medium ${
                  isActive
                    ? "bg-indigo-50 dark:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400"
                    : "text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-white"
                }`}
              >
                <Icon className={`w-5 h-5 ${isActive ? "text-indigo-600 dark:text-indigo-400" : "text-gray-400 group-hover:text-gray-500 dark:group-hover:text-gray-300"}`} />
                <span>{item.name}</span>
              </button>
            );
          })}
        </nav>
        
        <div className="p-4 border-t border-gray-200 dark:border-gray-800">
          <div className="flex items-center justify-between px-3 py-2">
            <div className="flex items-center space-x-3 min-w-0">
              <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-indigo-500 to-purple-500 flex items-center justify-center text-white font-medium text-sm flex-shrink-0">
                {(user?.user_metadata?.full_name || user?.email || "U").substring(0, 2).toUpperCase()}
              </div>
              <div className="flex flex-col min-w-0">
                <span className="text-sm font-medium text-gray-900 dark:text-white truncate">
                  {user?.user_metadata?.full_name || "User"}
                </span>
                <span className="text-xs text-gray-500 dark:text-gray-400 truncate">
                  {user?.email}
                </span>
              </div>
            </div>
            <button
              onClick={handleLogout}
              className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500 hover:text-rose-500 transition-colors"
              title="Sign Out"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </div>
      </aside>

      {/* 2. Mobile Drawer Navigation */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          {/* Overlay */}
          <div 
            className="fixed inset-0 bg-black/55 backdrop-blur-sm"
            onClick={() => setMobileMenuOpen(false)}
          ></div>

          {/* Drawer Panel */}
          <div className="relative flex-1 flex flex-col max-w-xs w-full bg-white dark:bg-[#111] border-r border-gray-200 dark:border-gray-800 h-full p-6 animate-in slide-in-from-left duration-200">
            <div className="flex items-center justify-between mb-8">
              <div className="flex items-center space-x-3">
                <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center">
                  <Bot className="w-5 h-5 text-white" />
                </div>
                <span className="text-xl font-bold text-gray-900 dark:text-white">B.bot</span>
              </div>
              <button 
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-500 hover:text-gray-800 dark:hover:text-white"
              >
                <X className="w-6 h-6" />
              </button>
            </div>

            <nav className="flex-1 space-y-1">
              {navigation.map((item) => {
                const isActive = activeTab === item.id;
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      setActiveTab(item.id);
                      setMobileMenuOpen(false);
                      console.log(`Switched to tab: ${item.name} via mobile menu`);
                    }}
                    className={`w-full flex items-center space-x-3 px-3 py-2.5 rounded-lg transition-all duration-200 font-medium ${
                      isActive
                        ? "bg-indigo-50 dark:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400"
                        : "text-gray-600 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800/50 hover:text-gray-900 dark:hover:text-white"
                    }`}
                  >
                    <Icon className={`w-5 h-5 ${isActive ? "text-indigo-600 dark:text-indigo-400" : "text-gray-400"}`} />
                    <span>{item.name}</span>
                  </button>
                );
              })}
            </nav>

            <div className="border-t border-gray-200 dark:border-gray-800 pt-4">
              <div className="flex items-center justify-between px-3 py-2">
                <div className="flex items-center space-x-3 min-w-0">
                  <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-indigo-500 to-purple-500 flex items-center justify-center text-white font-medium text-sm flex-shrink-0">
                    {(user?.user_metadata?.full_name || user?.email || "U").substring(0, 2).toUpperCase()}
                  </div>
                  <div className="flex flex-col min-w-0">
                    <span className="text-sm font-medium text-gray-900 dark:text-white truncate">
                      {user?.user_metadata?.full_name || "User"}
                    </span>
                    <span className="text-xs text-gray-500 dark:text-gray-400 truncate">
                      {user?.email}
                    </span>
                  </div>
                </div>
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
        </div>
      )}

      {/* 3. Main Application Panel */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        
        {/* Top Navbar (Mobile Only Header) */}
        <header className="flex md:hidden items-center justify-between px-6 py-4 bg-white dark:bg-[#111] border-b border-gray-200 dark:border-gray-800 flex-shrink-0">
          <div className="flex items-center space-x-3">
            <div className="w-8 h-8 rounded-lg bg-indigo-600 flex items-center justify-center">
              <Bot className="w-5 h-5 text-white" />
            </div>
            <span className="text-lg font-bold text-gray-900 dark:text-white">B.bot</span>
          </div>
          <button 
            onClick={() => setMobileMenuOpen(true)}
            className="p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-600 dark:text-gray-300"
          >
            <Menu className="w-6 h-6" />
          </button>
        </header>

        {/* Tab Views */}
        <div className="flex-1 overflow-y-auto">
          {activeTab === "overview" && (
            <div className="p-6 md:p-8">
              <header className="mb-8">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Overview</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1">Monitor your assistant usage and performance metrics.</p>
              </header>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
                {[
                  { name: "Total Visitor Conversations", value: "14,239", change: "+12.5%", trend: "up", icon: MessageSquareText },
                  { name: "Active Assistant Deployments", value: bots.length.toString(), change: "+2", trend: "up", icon: Activity },
                  { name: "Data Credits Consumed", value: "84.2%", change: "-2.4%", trend: "down", icon: Database }
                ].map((stat) => (
                  <div key={stat.name} className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm hover:shadow-md transition-shadow duration-200">
                    <div className="flex items-center justify-between mb-4">
                      <div className="w-12 h-12 rounded-xl bg-indigo-50 dark:bg-indigo-500/10 flex items-center justify-center">
                        <stat.icon className="w-6 h-6 text-indigo-600 dark:text-indigo-400" />
                      </div>
                      <div className={`flex items-center space-x-1 text-sm font-medium ${
                        stat.trend === "up" ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"
                      }`}>
                        <span>{stat.change}</span>
                        <TrendingUp className={`w-4 h-4 ${stat.trend === "down" ? "rotate-180" : ""}`} />
                      </div>
                    </div>
                    <h3 className="text-gray-500 dark:text-gray-400 text-sm font-medium">{stat.name}</h3>
                    <div className="mt-2 text-3xl font-bold text-gray-900 dark:text-white">{stat.value}</div>
                  </div>
                ))}
              </div>
              
              {/* Conversation Volume Chart */}
              <div className="mt-8 bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm">
                <div className="flex items-center justify-between mb-6">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Conversation Volume</h2>
                  <select className="bg-gray-50 dark:bg-gray-900 border border-gray-200 dark:border-gray-700 text-sm rounded-lg px-3 py-2 text-gray-700 dark:text-gray-300 outline-none focus:ring-2 focus:ring-indigo-500">
                    <option>Last 7 days</option>
                    <option>Last 30 days</option>
                    <option>All time</option>
                  </select>
                </div>
                <div className="h-64 flex items-end space-x-2 w-full">
                  {[40, 60, 45, 80, 55, 90, 75].map((height, i) => (
                    <div key={i} className="flex-1 bg-indigo-100 dark:bg-indigo-900/30 rounded-t-md relative group">
                      <div 
                        className="absolute bottom-0 w-full bg-indigo-500 dark:bg-indigo-500 rounded-t-md transition-all duration-500 group-hover:bg-indigo-400" 
                        style={{ height: `${height}%` }}
                      ></div>
                    </div>
                  ))}
                </div>
                <div className="flex justify-between mt-4 text-xs text-gray-500 dark:text-gray-400">
                  <span>Mon</span>
                  <span>Tue</span>
                  <span>Wed</span>
                  <span>Thu</span>
                  <span>Fri</span>
                  <span>Sat</span>
                  <span>Sun</span>
                </div>
              </div>
            </div>
          )}

          {activeTab === "factory" && (
            <div className="p-6 md:p-8">
              <header className="mb-8">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Assistant Factory</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1">Create and manage your AI assistants by syncing website data.</p>
              </header>

              {/* Sync Card */}
              <div className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm mb-8">
                <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">New Assistant</h2>
                <form onSubmit={handleSyncDataSource} className="flex flex-col sm:flex-row gap-4">
                  <div className="relative flex-1">
                    <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                      <Link2 className="h-5 w-5 text-gray-400" />
                    </div>
                    <input
                      type="url"
                      required
                      value={targetUrl}
                      onChange={(e) => setTargetUrl(e.target.value)}
                      className="block w-full pl-10 pr-3 py-2.5 border border-gray-200 dark:border-gray-700 rounded-lg leading-5 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition-colors"
                      placeholder="Target Website URL (e.g., https://yourwebsite.com)"
                    />
                  </div>
                  <button 
                    type="submit"
                    className="inline-flex items-center justify-center px-6 py-2.5 border border-transparent text-sm font-medium rounded-lg shadow-sm text-white bg-indigo-600 hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500 transition-colors cursor-pointer"
                  >
                    <Plus className="h-4 w-4 mr-2" />
                    Sync Data Source
                  </button>
                </form>
              </div>

              {/* Bots Table */}
              <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
                <div className="px-6 py-5 border-b border-gray-100 dark:border-gray-800 flex justify-between items-center">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Active Deployments</h2>
                  <span className="bg-indigo-50 dark:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 text-xs font-semibold px-2.5 py-0.5 rounded-full">
                    {bots.length} Total
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-800">
                    <thead className="bg-gray-50 dark:bg-gray-900/50">
                      <tr>
                        <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Bot Details</th>
                        <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Target URL</th>
                        <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Created</th>
                        <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Status</th>
                        <th scope="col" className="relative px-6 py-3"><span className="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody className="bg-white dark:bg-[#111] divide-y divide-gray-200 dark:divide-gray-800">
                      {bots.map((bot) => (
                        <tr key={bot.id} className="hover:bg-gray-50 dark:hover:bg-gray-900/50 transition-colors">
                          <td className="px-6 py-4 whitespace-nowrap">
                            <div className="flex items-center">
                              <div className="flex-shrink-0 h-10 w-10 bg-indigo-50 dark:bg-indigo-500/10 rounded-lg flex items-center justify-center">
                                <Bot className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                              </div>
                              <div className="ml-4">
                                <div className="text-sm font-medium text-gray-900 dark:text-white">
                                  Assistant {bot.id.split('_')[1]}
                                </div>
                                <div className="text-sm text-gray-500 dark:text-gray-400">{bot.id}</div>
                              </div>
                            </div>
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap">
                            <div className="text-sm text-gray-900 dark:text-gray-300">{bot.url}</div>
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap">
                            <div className="text-sm text-gray-500 dark:text-gray-400">{bot.date}</div>
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap">
                            {(bot.status === "Synced" || bot.status === "Active") ? (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-500/20">
                                <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
                                {bot.status}
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-400 border border-blue-200 dark:border-blue-500/20">
                                <RefreshCw className="w-3.5 h-3.5 mr-1 animate-spin" />
                                {bot.status}
                              </span>
                            )}
                          </td>
                          <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                            <button 
                              onClick={() => console.log("Configuring bot:", bot.id)}
                              className="text-indigo-600 dark:text-indigo-400 hover:text-indigo-900 dark:hover:text-indigo-300 cursor-pointer"
                            >
                              Configure
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {activeTab === "logs" && (
            <div className="flex flex-col h-[calc(100vh-65px)] md:h-screen overflow-hidden">
              <header className="px-6 md:px-8 py-6 border-b border-gray-200 dark:border-gray-800 flex-shrink-0 bg-white dark:bg-[#0a0a0a]">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Interaction Logs</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1">Review live and historical conversations.</p>
              </header>

              <div className="flex-1 flex overflow-hidden">
                {/* Sessions list */}
                <div className="w-full md:w-1/3 min-w-[300px] border-r border-gray-200 dark:border-gray-800 flex flex-col bg-white dark:bg-[#0a0a0a]">
                  <div className="p-4 border-b border-gray-200 dark:border-gray-800">
                    <div className="relative">
                      <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                        <Search className="h-4 w-4 text-gray-400" />
                      </div>
                      <input
                        type="text"
                        className="block w-full pl-10 pr-3 py-2 border border-gray-200 dark:border-gray-700 rounded-lg leading-5 bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm transition-colors"
                        placeholder="Search sessions..."
                      />
                    </div>
                  </div>
                  <div className="flex-1 overflow-y-auto">
                    {chatSessions.map((session) => {
                      const isActive = session.id === selectedSessionId;
                      return (
                        <button
                          key={session.id}
                          onClick={() => {
                            setSelectedSessionId(session.id);
                            console.log(`Switched interaction logs to session: ${session.visitor}`);
                          }}
                          className={`w-full text-left p-4 border-b border-gray-100 dark:border-gray-800/50 transition-all ${
                            isActive 
                              ? "bg-indigo-50 dark:bg-indigo-500/10 border-l-4 border-l-indigo-600 dark:border-l-indigo-500" 
                              : "hover:bg-gray-50 dark:hover:bg-gray-900 border-l-4 border-l-transparent"
                          }`}
                        >
                          <div className="flex justify-between items-start mb-1">
                            <span className="font-medium text-sm text-gray-900 dark:text-white">{session.visitor}</span>
                            <span className="text-xs text-gray-500 dark:text-gray-400 flex items-center">
                              <Clock className="w-3.5 h-3.5 mr-1" />
                              {session.time}
                            </span>
                          </div>
                          <div className="text-xs text-gray-500 dark:text-gray-400">
                            {session.messages.length} messages
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Messages view */}
                <div className="hidden md:flex flex-1 flex-col bg-gray-50 dark:bg-[#111] overflow-hidden">
                  <div className="p-4 border-b border-gray-200 dark:border-gray-800 bg-white dark:bg-[#0a0a0a] flex items-center justify-between shadow-sm flex-shrink-0">
                    <div className="flex items-center space-x-3">
                      <div className="w-10 h-10 rounded-full bg-indigo-100 dark:bg-indigo-900/30 flex items-center justify-center">
                        <User className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                      </div>
                      <div>
                        <h3 className="text-sm font-medium text-gray-900 dark:text-white">{currentSession.visitor}</h3>
                        <p className="text-xs text-emerald-600 dark:text-emerald-400 flex items-center">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 mr-1.5"></span>
                          Live Conversation
                        </p>
                      </div>
                    </div>
                    <button 
                      onClick={() => console.log("Operator takeover triggered for session:", currentSession.id)}
                      className="text-sm text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-white px-3 py-1.5 rounded-md border border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-800 transition-colors cursor-pointer"
                    >
                      Takeover Chat
                    </button>
                  </div>

                  <div className="flex-1 overflow-y-auto p-6 space-y-6">
                    {currentSession.messages.map((message) => {
                      const isVisitor = message.sender === "visitor";
                      return (
                        <div key={message.id} className={`flex ${isVisitor ? "justify-end" : "justify-start items-end space-x-2"}`}>
                          {!isVisitor && (
                            <div className="w-8 h-8 rounded-full bg-indigo-500 flex items-center justify-center flex-shrink-0">
                              <Bot className="w-4 h-4 text-white" />
                            </div>
                          )}
                          <div className={`rounded-2xl px-4 py-3 max-w-[80%] text-sm shadow-sm ${
                            isVisitor 
                              ? "bg-indigo-600 text-white rounded-tr-sm" 
                              : "bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 rounded-bl-sm border border-gray-100 dark:border-gray-700"
                          }`}>
                            <p>{message.text}</p>
                            <span className={`text-xs mt-1 block ${isVisitor ? "text-indigo-200 text-right" : "text-gray-400 dark:text-gray-500"}`}>
                              {message.time}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  
                  {/* Chat input mock */}
                  <div className="p-4 bg-white dark:bg-[#0a0a0a] border-t border-gray-200 dark:border-gray-800 flex-shrink-0">
                    <div className="flex items-center bg-gray-50 dark:bg-gray-900 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2">
                      <input 
                        type="text" 
                        placeholder="Type a message to take over..." 
                        className="flex-1 bg-transparent border-none focus:ring-0 text-sm text-gray-900 dark:text-white placeholder-gray-500 py-1 outline-none"
                        disabled
                      />
                      <button disabled className="p-1.5 text-gray-400 transition-colors">
                        <Search className="w-4 h-4 rotate-90" />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === "settings" && (
            <div className="p-6 md:p-8">
              <header className="mb-8">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Deployment Settings</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1">Configure and deploy your assistant to your website.</p>
              </header>

              <div className="max-w-4xl space-y-8">
                {/* Embed Code Card */}
                <div className="bg-white dark:bg-[#111] rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm overflow-hidden">
                  <div className="px-6 py-5 border-b border-gray-100 dark:border-gray-800 flex items-center space-x-3">
                    <div className="w-10 h-10 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 flex items-center justify-center">
                      <Code className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Embed Code</h2>
                      <p className="text-sm text-gray-500 dark:text-gray-400">Copy and paste this code snippet into the &lt;head&gt; of your website.</p>
                    </div>
                  </div>
                  
                  <div className="p-6 bg-gray-50 dark:bg-[#0a0a0a]">
                    <div className="relative group rounded-xl overflow-hidden bg-[#1e1e1e] border border-gray-800">
                      <div className="flex items-center justify-between px-4 py-2 bg-[#2d2d2d] border-b border-gray-800">
                        <div className="flex items-center space-x-2 text-xs text-gray-400">
                          <Terminal className="w-4 h-4" />
                          <span>index.html</span>
                        </div>
                        <button
                          onClick={handleCopyCode}
                          className="flex items-center space-x-1.5 px-2.5 py-1 rounded-md bg-white/5 hover:bg-white/10 text-gray-300 hover:text-white transition-colors text-xs font-medium cursor-pointer"
                        >
                          {copied ? (
                            <>
                              <Check className="w-3.5 h-3.5 text-emerald-400" />
                              <span className="text-emerald-400">Copied!</span>
                            </>
                          ) : (
                            <>
                              <Copy className="w-3.5 h-3.5" />
                              <span>Copy Code</span>
                            </>
                          )}
                        </button>
                      </div>
                      <div className="p-4 overflow-x-auto">
                        <pre className="text-sm font-mono text-gray-300 leading-relaxed">
                          <code>
                            <span className="text-pink-400">&lt;script&gt;</span>{"\n"}
                            {"  "}<span className="text-blue-400">window</span>.B_BOT_CONFIG = {"{"}{"\n"}
                            {"    "}clientId: <span className="text-emerald-400">&quot;b_bot_1a2b3c4d&quot;</span>,{"\n"}
                            {"    "}theme: <span className="text-emerald-400">&quot;{brandColor}&quot;</span>,{"\n"}
                            {"    "}position: <span className="text-emerald-400">&quot;bottom-right&quot;</span>{"\n"}
                            {"  "}{"}"};{"\n"}
                            <span className="text-pink-400">&lt;/script&gt;</span>{"\n"}
                            <span className="text-pink-400">&lt;script</span> <span className="text-blue-300">src</span>=<span className="text-emerald-400">&quot;https://cdn.b.bot/widget/v1.js&quot;</span> <span className="text-blue-300">async defer</span><span className="text-pink-400">&gt;&lt;/script&gt;</span>
                          </code>
                        </pre>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Configuration Card */}
                <div className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-6">Widget Settings</h2>
                  
                  <div className="space-y-6">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                        Brand Color Theme
                      </label>
                      <div className="flex items-center space-x-3">
                        {[
                          { id: "indigo", bg: "bg-indigo-600" },
                          { id: "rose", bg: "bg-rose-500" },
                          { id: "emerald", bg: "bg-emerald-500" },
                          { id: "amber", bg: "bg-amber-500" },
                          { id: "dark", bg: "bg-gray-900 dark:bg-white" }
                        ].map((color) => (
                          <button
                            key={color.id}
                            onClick={() => {
                              setBrandColor(color.id);
                              console.log("Updated brand color to:", color.id);
                            }}
                            className={`w-10 h-10 rounded-lg ${color.bg} border-2 cursor-pointer transition-all ${
                              brandColor === color.id 
                                ? "border-indigo-500 scale-110 ring-2 ring-indigo-500/20" 
                                : "border-transparent hover:scale-105"
                            }`}
                          />
                        ))}
                      </div>
                    </div>
                    
                    <hr className="border-gray-100 dark:border-gray-800" />
                    
                    <div className="flex items-center justify-between">
                      <div>
                        <h3 className="text-sm font-medium text-gray-900 dark:text-white">Remove Branding</h3>
                        <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">Hide the &quot;Powered by B.bot&quot; badge from the widget.</p>
                      </div>
                      <button 
                        onClick={() => {
                          setRemoveBranding(!removeBranding);
                          console.log("Toggled branding badge:", !removeBranding);
                        }}
                        className={`relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-indigo-600 focus:ring-offset-2 ${
                          removeBranding ? "bg-indigo-600" : "bg-gray-200 dark:bg-gray-800"
                        }`}
                      >
                        <span className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out ${
                          removeBranding ? "translate-x-5" : "translate-x-0"
                        }`} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === "account" && (
            <div className="p-6 md:p-8">
              <header className="mb-8">
                <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Account Settings</h1>
                <p className="text-gray-500 dark:text-gray-400 mt-1">Manage your personal profile and account credentials.</p>
              </header>

              <div className="max-w-xl">
                <div className="bg-white dark:bg-[#111] p-6 rounded-2xl border border-gray-100 dark:border-gray-800 shadow-sm">
                  <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-6">Profile Details</h2>

                  {profileMessage && (
                    <div className={`p-4 rounded-xl mb-6 text-sm text-center ${
                      profileMessage.type === "success" 
                        ? "bg-emerald-500/10 border border-emerald-500/30 text-emerald-400" 
                        : "bg-red-500/10 border border-red-500/30 text-red-400"
                    }`}>
                      {profileMessage.text}
                    </div>
                  )}

                  <form onSubmit={handleUpdateProfile} className="space-y-6">
                    <div>
                      <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                        Email Address
                      </label>
                      <input
                        type="email"
                        disabled
                        value={user?.email || ""}
                        className="block w-full px-4 py-2.5 border border-gray-200 dark:border-gray-700 rounded-lg bg-gray-50 dark:bg-gray-900/50 text-gray-500 dark:text-gray-400 cursor-not-allowed text-sm focus:outline-none"
                      />
                      <p className="text-xs text-gray-400 mt-1.5">Your email address cannot be changed, it is linked to your Google Account.</p>
                    </div>

                    <div>
                      <label htmlFor="full-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                        Full Name
                      </label>
                      <input
                        id="full-name"
                        type="text"
                        required
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                        className="block w-full px-4 py-2.5 border border-gray-200 dark:border-gray-700 rounded-lg bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm transition-colors"
                        placeholder="John Doe"
                      />
                    </div>

                    <div>
                      <label htmlFor="dob" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                        Date of Birth
                      </label>
                      <input
                        id="dob"
                        type="date"
                        value={dob}
                        onChange={(e) => setDob(e.target.value)}
                        className="block w-full px-4 py-2.5 border border-gray-200 dark:border-gray-700 rounded-lg bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 text-sm transition-colors"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={updatingProfile}
                      className="w-full inline-flex items-center justify-center px-6 py-2.5 border border-transparent text-sm font-medium rounded-lg shadow-sm text-white bg-indigo-600 hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-indigo-500 transition-colors disabled:opacity-75 cursor-pointer"
                    >
                      {updatingProfile ? (
                        <>
                          <RefreshCw className="h-4 w-4 mr-2 animate-spin" />
                          Saving Changes...
                        </>
                      ) : (
                        "Save Profile"
                      )}
                    </button>
                  </form>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
