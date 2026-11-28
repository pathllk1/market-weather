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

async function runDeepAudit() {
  console.log('='.repeat(80))
  console.log('       TURSO DATABASE DEEP FORENSIC AUDIT: ZERO & NULL ROOT CAUSES')
  console.log('='.repeat(80))

  // 0. Overall NULL pattern summary
  const nullPatterns = await client.execute(`
    SELECT
      COUNT(CASE WHEN temperature IS NULL AND us_aqi IS NOT NULL THEN 1 END) as weather_only_null,
      COUNT(CASE WHEN temperature IS NOT NULL AND us_aqi IS NULL THEN 1 END) as aqi_only_null,
      COUNT(CASE WHEN temperature IS NULL AND us_aqi IS NULL THEN 1 END) as both_null,
      COUNT(CASE WHEN temperature IS NULL OR apparent_temperature IS NULL OR relative_humidity IS NULL OR precipitation IS NULL OR wind_speed IS NULL OR weather_code IS NULL OR us_aqi IS NULL OR pm2_5 IS NULL OR pm10 IS NULL OR carbon_monoxide IS NULL OR nitrogen_dioxide IS NULL OR sulphur_dioxide IS NULL OR ozone IS NULL OR latitude IS NULL OR longitude IS NULL THEN 1 END) as total_any_null
    FROM weather_aqi
  `)
  const np = nullPatterns.rows[0]
  const totalWeatherNull = Number(np.weather_only_null || 0) + Number(np.both_null || 0)
  const totalAqiNull = Number(np.aqi_only_null || 0) + Number(np.both_null || 0)
  const totalAnyNull = Number(np.total_any_null || 0)

  console.log('\n--- 0. CORRUPTED NULL SUMMARY ---')
  console.table([np])

  // 1. Audit NULL Weather rows
  console.log(`\n--- 1. FORENSIC AUDIT: ${totalWeatherNull} NULL WEATHER ROWS ---`)
  if (totalWeatherNull > 0) {
    const nullWeatherRes = await client.execute(`
      SELECT 
        city, state, 
        COUNT(*) as null_weather_count,
        MIN(timestamp_utc) as earliest_incident,
        MAX(timestamp_utc) as latest_incident,
        ROUND(AVG(us_aqi), 1) as avg_aqi_during_null_weather
      FROM weather_aqi
      WHERE temperature IS NULL
      GROUP BY city, state
      ORDER BY null_weather_count DESC
      LIMIT 25
    `)
    console.log(`Top cities affected by NULL weather metrics (Total rows: ${totalWeatherNull}):`)
    console.table(nullWeatherRes.rows)

    const sampleNullWeather = await client.execute(`
      SELECT id, city, state, timestamp_utc, timestamp_local, temperature, relative_humidity, us_aqi, pm2_5, pm10
      FROM weather_aqi
      WHERE temperature IS NULL
      ORDER BY timestamp_utc DESC
      LIMIT 10
    `)
    console.log('Latest sample records with NULL weather data:')
    console.table(sampleNullWeather.rows)
  } else {
    console.log('No NULL weather rows found.')
  }

  // 2. Audit NULL AQI rows
  console.log(`\n--- 2. FORENSIC AUDIT: ${totalAqiNull} NULL AIR QUALITY ROWS ---`)
  if (totalAqiNull > 0) {
    const nullAqiByCity = await client.execute(`
      SELECT 
        city, state,
        COUNT(*) as null_aqi_count,
        MIN(timestamp_utc) as earliest_incident,
        MAX(timestamp_utc) as latest_incident
      FROM weather_aqi
      WHERE us_aqi IS NULL
      GROUP BY city, state
      ORDER BY null_aqi_count DESC
      LIMIT 25
    `)
    console.table(nullAqiByCity.rows)

    const sampleNullAqi = await client.execute(`
      SELECT id, city, state, timestamp_utc, timestamp_local, temperature, relative_humidity, us_aqi, pm2_5, pm10
      FROM weather_aqi
      WHERE us_aqi IS NULL
      ORDER BY timestamp_utc DESC
      LIMIT 10
    `)
    console.log('Latest sample records with NULL AQI data:')
    console.table(sampleNullAqi.rows)
  } else {
    console.log('No NULL air quality rows found.')
  }

  // 2b. Daily NULL breakdown
  if (totalAnyNull > 0) {
    console.log('\n--- 2B. NULL INCIDENCE BY DATE (UTC) ---')
    const nullsByDate = await client.execute(`
      SELECT
        SUBSTR(timestamp_utc, 1, 10) as date_utc,
        COUNT(CASE WHEN temperature IS NULL THEN 1 END) as null_weather,
        COUNT(CASE WHEN us_aqi IS NULL THEN 1 END) as null_aqi,
        COUNT(CASE WHEN temperature IS NULL AND us_aqi IS NULL THEN 1 END) as null_both,
        COUNT(*) as total_rows
      FROM weather_aqi
      GROUP BY date_utc
      HAVING null_weather > 0 OR null_aqi > 0
      ORDER BY date_utc DESC
    `)
    console.table(nullsByDate.rows)
  }

  // 3. Audit Exact Zero Temperature & Apparent Temperature rows
  const zeroTempRes = await client.execute(`
    SELECT id, city, state, timestamp_utc, timestamp_local, temperature, apparent_temperature, relative_humidity, precipitation, wind_speed, weather_code, us_aqi
    FROM weather_aqi
    WHERE temperature = 0 OR apparent_temperature = 0
    ORDER BY timestamp_utc DESC
  `)
  console.log(`\n--- 3. FORENSIC AUDIT: ${zeroTempRes.rows.length} EXACT ZERO (0.0°C) TEMP / APPARENT TEMP ROWS ---`)
  if (zeroTempRes.rows.length > 0) {
    console.table(zeroTempRes.rows.slice(0, 25))
    const suspiciousZeroTemp = zeroTempRes.rows.filter(r =>
      (r.temperature === 0 && (r.apparent_temperature === 0 || r.relative_humidity === 0 || Math.abs(Number(r.apparent_temperature ?? 0)) > 10))
      || (r.apparent_temperature === 0 && Math.abs(Number(r.temperature ?? 0)) > 10)
    )
    console.log(`Suspicious/corrupted zero-temp rows (mismatch or correlated 0s): ${suspiciousZeroTemp.length}`)
    if (suspiciousZeroTemp.length > 0) console.table(suspiciousZeroTemp)
  }

  // 4. Inconsistency check: weather_code = 0 while precipitation > 0
  console.log('\n--- 4. LOGICAL INCONSISTENCY AUDIT: weather_code vs precipitation ---')
  const rainContradiction = await client.execute(`
    SELECT COUNT(*) as count
    FROM weather_aqi
    WHERE weather_code = 0 AND precipitation > 0
  `)
  console.log(`• Rows with weather_code = 0 (Clear Sky) BUT precipitation > 0: ${rainContradiction.rows[0]?.count}`)

  const rainWithWeatherCode = await client.execute(`
    SELECT weather_code, COUNT(*) as count, ROUND(AVG(precipitation), 2) as avg_rain, MAX(precipitation) as max_rain
    FROM weather_aqi
    WHERE precipitation > 0
    GROUP BY weather_code
    ORDER BY count DESC
    LIMIT 10
  `)
  console.log('Precipitation distribution across weather codes:')
  console.table(rainWithWeatherCode.rows)

  // 5. Zero Gas Concentrations Analysis (NO2=0, SO2=0, Ozone=0)
  console.log('\n--- 5. FORENSIC AUDIT: ZERO GAS CONCENTRATIONS (NO2, SO2, Ozone) ---')
  const zeroGasesSummary = await client.execute(`
    SELECT 
      COUNT(CASE WHEN nitrogen_dioxide = 0 THEN 1 END) as zero_no2_count,
      COUNT(CASE WHEN sulphur_dioxide = 0 THEN 1 END) as zero_so2_count,
      COUNT(CASE WHEN ozone = 0 THEN 1 END) as zero_ozone_count,
      COUNT(CASE WHEN nitrogen_dioxide = 0 AND ozone = 0 THEN 1 END) as zero_both_no2_o3
    FROM weather_aqi
  `)
  console.table(zeroGasesSummary.rows)

  // 6. Audit of historical_candles table in Turso
  const candlesAudit = await client.execute(`
    SELECT 
      COUNT(*) as total_candles,
      COUNT(DISTINCT symbol) as unique_symbols,
      MIN(date) as min_date,
      MAX(date) as max_date,
      COUNT(CASE WHEN close = 0 THEN 1 END) as zero_close,
      COUNT(CASE WHEN open = 0 THEN 1 END) as zero_open,
      COUNT(CASE WHEN high = 0 THEN 1 END) as zero_high,
      COUNT(CASE WHEN low = 0 THEN 1 END) as zero_low,
      COUNT(CASE WHEN volume = 0 THEN 1 END) as zero_volume,
      COUNT(CASE WHEN high < low THEN 1 END) as high_less_than_low,
      COUNT(CASE WHEN high < close OR high < open THEN 1 END) as invalid_high,
      COUNT(CASE WHEN low > close OR low > open THEN 1 END) as invalid_low
    FROM historical_candles
  `)
  console.log(`\n--- 6. AUDIT: historical_candles TABLE (${Number(candlesAudit.rows[0]?.total_candles || 0).toLocaleString()} Rows) ---`)
  console.table(candlesAudit.rows)

  // 7. Audit of technical_analysis table
  const techAudit = await client.execute(`
    SELECT 
      COUNT(*) as total_records,
      COUNT(DISTINCT symbol) as unique_symbols,
      COUNT(CASE WHEN overall_score = 0 THEN 1 END) as zero_overall_score,
      COUNT(CASE WHEN current_price = 0 THEN 1 END) as zero_current_price
    FROM technical_analysis
  `)
  console.log(`\n--- 7. AUDIT: technical_analysis TABLE (${Number(techAudit.rows[0]?.total_records || 0).toLocaleString()} Rows) ---`)
  console.table(techAudit.rows)

  // 8. Audit of ai_technical_reviews table
  const aiAudit = await client.execute(`
    SELECT 
      COUNT(*) as total_reviews,
      COUNT(CASE WHEN ai_score = 0 THEN 1 END) as zero_ai_score,
      COUNT(CASE WHEN algorithmic_score = 0 THEN 1 END) as zero_algo_score,
      COUNT(CASE WHEN current_price = 0 THEN 1 END) as zero_price,
      COUNT(CASE WHEN executive_summary IS NULL OR executive_summary = '' THEN 1 END) as blank_summary
    FROM ai_technical_reviews
  `)
  console.log(`\n--- 8. AUDIT: ai_technical_reviews TABLE (${Number(aiAudit.rows[0]?.total_reviews || 0).toLocaleString()} Rows) ---`)
  console.table(aiAudit.rows)

  console.log('\n' + '='.repeat(80))
  console.log('                     DEEP FORENSIC AUDIT COMPLETE')
  console.log('='.repeat(80))
}

runDeepAudit().catch((err) => {
  console.error('Deep audit failed:', err)
  process.exit(1)
})
