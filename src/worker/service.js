// @ts-check
// Windows：把 worker 登記成「登入時執行」的工作排程，在背景跑、不開視窗，掛掉一分鐘後自動重啟。

import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { home, logPath } from './config.js'

export const TASK = 'yt-relay worker'
const SCRIPT = fileURLToPath(new URL('../../bin/yt-relay.js', import.meta.url))

/**
 * 跑一段 PowerShell。值一律從環境變數傳進去，不拼進指令裡，路徑有空白或引號也不會壞。
 * @param {string} script @param {Record<string, string>} env
 */
function powershell(script, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('error', reject)
    child.on('close', (code) => (code === 0 ? resolve(output.trim()) : reject(new Error(output.trim() || `exit ${code}`))))
  })
}

function requireWindows() {
  if (process.platform !== 'win32')
    throw new Error('只有 Windows 能自動安裝；其他系統用 systemd、launchd 或 pm2 跑 `yt-relay worker`')
}

// node 用實際的路徑：用 fnm、nvm 時 process.execPath 可能是只在這個 shell 裡存在的捷徑，重開機就不見了
const env = () => ({
  YTR_TASK: TASK,
  YTR_NODE: fs.realpathSync(process.execPath),
  YTR_SCRIPT: SCRIPT,
  YTR_HOME: home(),
  YTR_SELF: String(process.pid),
})

// 停掉排程後 node 還會在，要另外找出來砍掉（跟 yt_tunnel.ps1 一樣）。
// 只砍排程啟動的那種（帶 --log-file），也不能砍到正在跑 install／uninstall 的自己
const STOP = `
if (Get-ScheduledTask -TaskName $env:YTR_TASK -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $env:YTR_TASK }
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like "*$($env:YTR_SCRIPT)*worker --log-file*" -and [string]$_.ProcessId -ne $env:YTR_SELF } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
`

export async function install() {
  requireWindows()
  fs.mkdirSync(home(), { recursive: true })
  await powershell(
    `$ErrorActionPreference = 'Stop'
${STOP}
# conhost --headless 完全不開視窗；預設終端機是 Windows Terminal 時，-WindowStyle Hidden 還是會開分頁
$arg = '--headless "' + $env:YTR_NODE + '" "' + $env:YTR_SCRIPT + '" worker --log-file'
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $arg -WorkingDirectory $env:YTR_HOME
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries \`
  -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable \`
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $env:YTR_TASK -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $env:YTR_TASK`,
    env(),
  )
}

export async function uninstall() {
  requireWindows()
  await powershell(
    `${STOP}
if (Get-ScheduledTask -TaskName $env:YTR_TASK -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $env:YTR_TASK -Confirm:$false }`,
    env(),
  )
}

/** @returns {Promise<string>} 工作排程的狀態，沒登記就是空字串 */
export async function taskState() {
  if (process.platform !== 'win32') return ''
  return /** @type {string} */ (
    await powershell(
      `$task = Get-ScheduledTask -TaskName $env:YTR_TASK -ErrorAction SilentlyContinue
if ($task) { [string]$task.State }`,
      env(),
    ).catch(() => '')
  )
}

/** 寫進檔案的 log，超過 5 MB 換一個檔 @param {boolean} toFile */
export function createLogger(toFile) {
  const file = logPath()
  if (toFile) fs.mkdirSync(home(), { recursive: true })
  return (/** @type {string} */ message) => {
    const line = `${new Date().toISOString()} ${message}`
    if (!toFile) {
      console.log(line)
      return
    }
    try {
      if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > 5 * 1024 * 1024) fs.renameSync(file, `${file}.1`)
      fs.appendFileSync(file, `${line}\n`)
    } catch {
      // 寫不進 log 也不要讓 worker 掛掉
    }
  }
}
