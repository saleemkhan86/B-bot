require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// Initialize Supabase Client
// Ensure you have SUPABASE_URL and SUPABASE_ANON_KEY in your .env file
const supabaseUrl = process.env.SUPABASE_URL || 'YOUR_SUPABASE_URL';
const supabaseKey = process.env.SUPABASE_ANON_KEY || 'YOUR_SUPABASE_ANON_KEY';
const supabase = createClient(supabaseUrl, supabaseKey);

// ==========================================
// AUTH ROUTES
// ==========================================

/**
 * Route: /auth/google
 * Description: Initializes a "Sign in with Google" OAuth flow.
 * It securely forwards the validated session back to our frontend dashboard.
 */
app.get('/auth/google', async (req, res) => {
    try {
        // We use the Supabase client to trigger the OAuth sign-in.
        // We provide the redirectTo URL which should match the URL configured
        // in your Supabase Dashboard > Authentication > URL Configuration > Site URL or Redirect URLs.
        const { data, error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: process.env.FRONTEND_URL || 'http://localhost:3000/dashboard'
            }
        });

        if (error) {
            console.error('Error initializing Google OAuth:', error.message);
            return res.status(400).json({ error: error.message });
        }

        // The data.url contains the Google OAuth URL.
        // We can either redirect the user directly from the backend, 
        // or return the URL to the frontend so the frontend can redirect.
        // Returning the URL is often preferred in SPA/React/Next.js architectures.
        res.json({ url: data.url });

    } catch (err) {
        console.error('Unexpected server error:', err);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// Basic health check route
app.get('/health', (req, res) => {
    res.json({ status: 'OK', message: 'B.bot Backend is running' });
});

// Start the server
app.listen(PORT, () => {
    console.log(`Backend server listening on port ${PORT}`);
});
