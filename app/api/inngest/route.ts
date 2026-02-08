import { serve } from "inngest/next";
import { inngest } from "@/lib/inngest/client";
import { generateVideo } from "@/lib/inngest/functions/generate-video";

// Create an API that serves zero functions
export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [
    generateVideo
  ],
});
