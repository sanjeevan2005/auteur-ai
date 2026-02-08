import { NextRequest, NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { inngest } from "@/lib/inngest/client";

export async function POST(request: NextRequest) {
    try {
        const { userId } = await auth();
        if (!userId) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = await request.json();
        const {
            sceneId,
            projectId, // Ensure this is passed from frontend!
            sceneIndex,
            sceneType,
            sceneDescription,
            dialogue,
            speakerName,
            aspectRatio,
            aestheticDescription,
            thumbnailUrl,
            charactersInScene,
            brandName,
            includeBrandLogo,
        } = body;

        // Trigger Inngest event
        await inngest.send({
            name: "video/generate-scene",
            data: {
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
                charactersInScene,
                brandName,
                includeBrandLogo,
            },
        });

        return NextResponse.json({
            success: true,
            message: `Video generation started for Scene ${sceneIndex + 1}`,
            jobId: sceneId // Using sceneId as reference for now
        });
    } catch (error) {
        console.error("Error triggering video generation:", error);
        return NextResponse.json(
            {
                error:
                    error instanceof Error
                        ? error.message
                        : "Failed to trigger generation",
            },
            { status: 500 }
        );
    }
}
