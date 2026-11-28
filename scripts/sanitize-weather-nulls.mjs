import { createClient } from '@libsql/client'
import fs from 'node:fs'
import path from 'node:path'

function loadEnv() {
  const env = { ...process.env }
  const envPath = path.resolve(process.cwd(), '.env')
  if (!fs.existsSync(envPath)) return env
  const content = fs.readFileSync(envPath, 'utf-8')
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const equalsIdx = trimmed.indexOf('=')
    if (equalsIdx !== -1) {
      const key = trimmed.slice(0, equalsIdx).trim()
      let val = trimmed.slice(equalsIdx + 1).trim()
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith('\'') && val.endsWith('\''))) {
        val = val.slice(1, -1)
      }
      if (!env[key]) env[key] = val
    }
  }
  return env
}

const env = loadEnv()
const client = createClient({
  url: env.TURSO_DATABASE_URL || 'file:turso_security.db',
  authToken: env.TURSO_AUTH_TOKEN
})

// Corrupted NULL or impossible exact-zero telemetry signatures from Open-Meteo outages.
// Note: genuine 0.0°C readings (e.g., Leh Ladakh / Tawang in winter) have non-zero humidity
// and apparent_temperature within ~5°C of 0°C, so they are preserved.
const CORRUPTED_WHERE_CLAUSE = `
  temperature IS NULL
  OR apparent_temperature IS NULL
  OR relative_humidity IS NULL
  OR precipitation IS NULL
  OR wind_speed IS NULL
  OR weather_code IS NULL
  OR us_aqi IS NULL
  OR pm2_5 IS NULL
  OR pm10 IS NULL
  OR carbon_monoxide IS NULL
  OR nitrogen_dioxide IS NULL
  OR sulphur_dioxide IS NULL
  OR ozone IS NULL
  OR latitude IS NULL
  OR longitude IS NULL
  OR relative_humidity <= 0
  OR relative_humidity > 100
  OR us_aqi <= 0
  OR pm2_5 <= 0
  OR pm10 <= 0
  OR carbon_monoxide <= 0
  OR (temperature = 0 AND apparent_temperature = 0)
  OR (temperature = 0 AND ABS(apparent_temperature) > 10)
  OR (apparent_temperature = 0 AND ABS(temperature) > 10)
  OR (weather_code = 0 AND precipitation > 0)
`

async function main() {
  const isApply = process.argv.includes('--apply')
  console.log('='.repeat(70))
  console.log(` TURSO WEATHER DATA SANITATION TOOL (${isApply ? 'APPLY MODE' : 'DRY-RUN MODE'})`)
  console.log('='.repeat(70))

  const breakdown = await client.execute(`
    SELECT
      COUNT(CASE WHEN temperature IS NULL OR apparent_temperature IS NULL OR relative_humidity IS NULL OR precipitation IS NULL OR wind_speed IS NULL OR weather_code IS NULL THEN 1 END) as null_weather,
      COUNT(CASE WHEN us_aqi IS NULL OR pm2_5 IS NULL OR pm10 IS NULL OR carbon_monoxide IS NULL OR nitrogen_dioxide IS NULL OR sulphur_dioxide IS NULL OR ozone IS NULL THEN 1 END) as null_aqi,
      COUNT(CASE WHEN latitude IS NULL OR longitude IS NULL THEN 1 END) as null_coords,
      COUNT(CASE WHEN relative_humidity <= 0 OR relative_humidity > 100 OR us_aqi <= 0 OR pm2_5 <= 0 OR pm10 <= 0 OR carbon_monoxide <= 0 OR (temperature = 0 AND apparent_temperature = 0) OR (temperature = 0 AND ABS(apparent_temperature) > 10) OR (apparent_temperature = 0 AND ABS(temperature) > 10) OR (weather_code = 0 AND precipitation > 0) THEN 1 END) as corrupted_zeros,
      COUNT(*) as total_corrupted
    FROM weather_aqi
    WHERE ${CORRUPTED_WHERE_CLAUSE}
  `)

  const stats = breakdown.rows[0]
  const totalCorrupted = Number(stats?.total_corrupted || 0)

  console.log(`\n• Records with NULL weather metrics          : ${Number(stats?.null_weather || 0)}`)
  console.log(`• Records with NULL air quality metrics      : ${Number(stats?.null_aqi || 0)}`)
  console.log(`• Records with NULL coordinates              : ${Number(stats?.null_coords || 0)}`)
  console.log(`• Records with corrupted/impossible zeros    : ${Number(stats?.corrupted_zeros || 0)}`)
  console.log(`• Total distinct corrupted rows to purge     : ${totalCorrupted}`)

  if (totalCorrupted === 0) {
    const totalRes = await client.execute('SELECT COUNT(*) as cnt FROM weather_aqi')
    console.log(`\n✅ Database is 100% clean! Total active records: ${Number(totalRes.rows[0]?.cnt).toLocaleString()}`)
    return
  }

  if (!isApply) {
    console.log('\n⚠️ DRY RUN ONLY. No changes have been made to the database.')
    console.log('To purge corrupted rows, run:')
    console.log('   node scripts/sanitize-weather-nulls.mjs --apply\n')
    return
  }

  const delRes = await client.execute(`DELETE FROM weather_aqi WHERE ${CORRUPTED_WHERE_CLAUSE}`)
  console.log(`\n✅ Deleted ${delRes.rowsAffected} corrupted weather_aqi records.`)

  const finalTotal = await client.execute('SELECT COUNT(*) as cnt FROM weather_aqi')
  console.log(`🎉 Sanitation complete! Remaining clean records: ${Number(finalTotal.rows[0]?.cnt).toLocaleString()}`)
}

main().catch((err) => {
  console.error('Sanitation failed:', err)
  process.exit(1)
})
