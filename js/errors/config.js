// js/errors/config.js
// הגדרות החיבור ל-Supabase למעקב תקלות. משותף לאתר (index.html) ולפאנל הניהול (admin/).
//
// Fill in from Supabase → Project Settings → API:
//   url      = Project URL      (https://xxxx.supabase.co)
//   anonKey  = anon public key  (safe to publish: it can only INSERT rows, see supabase/error_logs.sql)
// NEVER put the service_role key here: this file is public.
// Empty = off: errors are still written to the browser console, nothing is sent.

self.ErrorLogConfig = {
  url: 'https://tpzqsyopzpnipxrxwnsn.supabase.co',
  anonKey: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRwenFzeW9wenBuaXB4cnh3bnNuIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTcyNTkzNDAsImV4cCI6MjExMjgzNTM0MH0.6zQ6T7FsXgfL_Yc9stOj95lSrIqaUzpxQYGVMDf5eIc',
  table: 'error_logs',
};
