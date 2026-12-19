import { isPlaylistConfigured } from "@/lib/spotify/owner"
import { OnboardingForm } from "./onboarding-form"

export default function OnboardingPage() {
  return <OnboardingForm playlists={isPlaylistConfigured()} />
}
