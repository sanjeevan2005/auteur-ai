import { inngest } from "@/lib/inngest/client";
import { GoogleGenAI, VideoGenerationReferenceImage, VideoGenerationReferenceType } from "@google/genai";
import { UTApi } from "uploadthing/server";
import { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

// Initialize existing clients
const prisma = new PrismaClient();
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const utapi = new UTApi();

// --- Helper Functions (Copied from route.ts to ensure standalone execution) ---

async function fetchImageAsBuffer(url: string): Promise<Buffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Failed to fetch image: ${response.status}`);
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

async function createCharacterGrid(angleUrls: string[]): Promise<Buffer> {
  const images: Buffer[] = [];
  for (let i = 0; i < Math.min(4, angleUrls.length); i++) {
    if (angleUrls[i]) {
      const buffer = await fetchImageAsBuffer(angleUrls[i]);
      images.push(buffer);
    }
  }
  while (images.length < 4) {
    images.push(images[0] || Buffer.alloc(0));
  }
  const tileSize = 512;
  const resizedImages = await Promise.all(
    images.map((img) => sharp(img).resize(tileSize, tileSize, { fit: "cover" }).toBuffer())
  );
  const gridSize = tileSize * 2;
  return await sharp({
    create: {
      width: gridSize,
      height: gridSize,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    },
  })
    .composite([
      { input: resizedImages[0], left: 0, top: 0 },
      { input: resizedImages[1], left: tileSize, top: 0 },
      { input: resizedImages[2], left: 0, top: tileSize },
      { input: resizedImages[3], left: tileSize, top: tileSize },
    ])
    .png()
    .toBuffer();
}

function buildVideoPrompt(
  sceneDescription: string,
  dialogue: string | null,
  speakerName: string | null,
  sceneType: string,
  aestheticDescription: string,
  brandName: string | null,
  includeBrandLogo: boolean,
  charactersInScene: any[]
): string {
    const characterNames = charactersInScene.map((c) => c.name).join(" and ");

    let prompt = `Create a cinematic video scene with the following details:

VISUAL DESCRIPTION: ${sceneDescription}

ART STYLE: ${aestheticDescription}

SCENE TYPE: ${
        sceneType === "scene"
            ? "Speaking/dialogue scene"
            : sceneType === "broll"
            ? "B-roll/ambient footage"
            : "Infographic/visual display"
    }`;

    if (characterNames) {
        prompt += `\n\nCHARACTERS IN SCENE: ${characterNames}`;
        if (charactersInScene.length > 0) {
            prompt += ` (reference images provided for character consistency)`;
        }
    }

    if (dialogue && speakerName) {
        prompt += `\n\nDIALOGUE: ${speakerName} says: "${dialogue}"`;
        prompt += `\nGenerate appropriate voice audio for this dialogue that matches the character.`;
    } else if (dialogue) {
        prompt += `\n\nVOICEOVER: "${dialogue}"`;
    }

    if (includeBrandLogo && brandName) {
        prompt += `\n\nBRANDING: Subtly incorporate "${brandName}" branding into the scene.`;
    }

    prompt += `\n\nREQUIREMENTS:
- Maintain consistent character appearance using the provided reference images
- Create smooth, cinematic motion
- Generate appropriate ambient sound and any dialogue audio
- Match the visual style described above`;

    return prompt;
}

// --- Inngest Function ---

export const generateVideo = inngest.createFunction(
  { 
    id: "generate-video",
    concurrency: { limit: 1 } // Process one video at a time per user if needed, or global limit
  },
  { event: "video/generate-scene" },
  async ({ event, step }) => {
    const { 
      sceneId, 
      projectId, 
      userId,
      sceneIndex,
      sceneType,
      sceneDescription,
      dialogue,
      speakerName,
      aspectRatio,
      aestheticDescription,
      thumbnailUrl,
      charactersInScene = [],
      brandName,
      includeBrandLogo
    } = event.data;

    const isPortrait = aspectRatio === "9:16";

    // 1. Prepare and Start Generation
    const operationName = await step.run("start-generation", async () => {
      const prompt = buildVideoPrompt(
        sceneDescription,
        dialogue,
        speakerName,
        sceneType,
        aestheticDescription,
        brandName,
        includeBrandLogo,
        charactersInScene
      );

      const thumbnailBuffer = await fetchImageAsBuffer(thumbnailUrl);
      const thumbnailBase64 = thumbnailBuffer.toString("base64");
      
      let operation;

      if (isPortrait) {
        // Portrait Mode (Image-to-Video)
        operation = await ai.models.generateVideos({
            model: "veo-3.1-generate-preview",
            prompt: prompt,
            image: {
                imageBytes: thumbnailBase64,
                mimeType: "image/png",
            },
            config: {
                aspectRatio: "9:16",
                personGeneration: "allow_adult",
            },
        });
      } else {
         // Landscape Mode (Reference Images)
         const referenceImages: VideoGenerationReferenceImage[] = [];
         
         // Thumbnail
            referenceImages.push({
                image: {
                    imageBytes: thumbnailBase64,
                    mimeType: "image/png",
                },
                referenceType: VideoGenerationReferenceType.ASSET,
            });

            // Character Grids
            for (let i = 0; i < Math.min(2, charactersInScene.length); i++) {
                const char = charactersInScene[i];
                if (char.attireAngles && char.attireAngles.length >= 4) {
                    try {
                        const gridBuffer = await createCharacterGrid(char.attireAngles);
                        const gridBase64 = gridBuffer.toString("base64");
                        referenceImages.push({
                            image: {
                                imageBytes: gridBase64,
                                mimeType: "image/png",
                            },
                            referenceType: VideoGenerationReferenceType.ASSET,
                        });
                    } catch (e) {
                         console.warn(`Failed grid for ${char.name}`, e);
                    }
                }
            }

            operation = await ai.models.generateVideos({
                model: "veo-3.1-generate-preview",
                prompt: prompt,
                config: {
                    aspectRatio: "16:9",
                    durationSeconds: 8,
                    personGeneration: "allow_adult",
                    referenceImages: referenceImages,
                },
            });
      }
      
      return operation.name;
    });

    // 2. Poll for Completion
    let isDone = false;
    let pollCount = 0;
    const maxPolls = 60; // 10 minutes (10s interval)

    while (!isDone && pollCount < maxPolls) {
        pollCount++;
        await step.sleep(`wait-for-poll-${pollCount}`, "10s");

        const statusResult = await step.run(`poll-status-${pollCount}`, async () => {
             // @ts-ignore - SDK types might be mismatching, but this structure works in route.ts
             const checkOp = await ai.operations.getVideosOperation({
                operation: { name: operationName as string } as any
             });
             
             if (checkOp.done) {
                 const vid = checkOp.response?.generatedVideos?.[0]?.video;
                 if (vid) {
                     return { done: true, uri: vid.uri };
                 }
                 throw new Error("Operation done but no video returned");
             }
             return { done: false };
        });

        if (statusResult.done) {
            isDone = true;
        }
    }

    if (!isDone) {
        throw new Error("Video generation timed out after 10 minutes");
    }

    // 3. Download and Upload
    const finalVideoUrl = await step.run("download-and-upload", async () => {
        // @ts-ignore
         const finalOp = await ai.operations.getVideosOperation({
            operation: { name: operationName as string } as any
         });
         // @ts-ignore
         const videoFile = finalOp.response?.generatedVideos?.[0]?.video;
         if (!videoFile) throw new Error("No video file found");

         // Temp file
        const tempDir = os.tmpdir();
        const tempFilePath = path.join(tempDir, `scene-${sceneIndex}-${Date.now()}.mp4`);
        
        // Download
        await ai.files.download({
            file: videoFile,
            downloadPath: tempFilePath,
        });

        // Upload to UploadThing
        const videoBuffer = fs.readFileSync(tempFilePath);
        // Blob/File polyfills might be needed in Node environment if not present, but Next.js usually has them.
        const blob = new Blob([videoBuffer], { type: "video/mp4" });
        const file = new File([blob], `scene-${sceneIndex}-video.mp4`, { type: "video/mp4" });
        
        const uploadResponse = await utapi.uploadFiles([file]);
        
        // Cleanup
        fs.unlinkSync(tempFilePath);

        if (uploadResponse[0]?.data?.url) {
            return uploadResponse[0].data.url;
        } else {
             // Fallback to URI if upload failed
             return videoFile.uri || "";
        }
    });

    // 4. Save to Database
    await step.run("save-asset", async () => {
        await prisma.asset.create({
            data: {
                type: "video",
                url: finalVideoUrl,
                prompt: `Scene ${sceneIndex}: ${sceneDescription}`,
                projectId: projectId,
                sceneId: sceneId,
            }
        });
    });

    return { success: true, videoUrl: finalVideoUrl };
  }
);
