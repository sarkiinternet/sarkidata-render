---
name: Sarki frontend/backend split
description: Hosting and authentication constraints for the static Netlify frontend and Replit API.
---

The frontend is prepared for Netlify at `sarki.com.ng`; API calls should go directly to the Replit backend at `api.sarki.com.ng`. Keep the API hostname on a subdomain of the frontend's parent domain and allow only the exact frontend origin with credentialed CORS.

**Why:** cross-site cookie behavior can break login, and Netlify external proxy rewrites have a 26-second timeout that is unsafe for provider purchase requests.

**How to apply:** publish the backend CORS changes, connect `api.sarki.com.ng` to the Replit deployment, deploy the static build on Netlify, and move the root-domain DNS only after the API subdomain and PayVessel webhook URL are ready.
