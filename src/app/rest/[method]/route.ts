import { handleSubsonic } from '@/lib/subsonic'
import { embyCorsPreflight } from '@/lib/emby/cors'

export const dynamic = 'force-dynamic'
export const GET = handleSubsonic
export const POST = handleSubsonic
export const HEAD = handleSubsonic
export const OPTIONS = embyCorsPreflight
