import {useTranslation} from "../i18n";
import {useAppSelector} from "../store";
import {HelpPopover} from "./HelpPopover";

const help = {
  en: [
    ["Choose the layer", "Open the saved profile and select a gray boundary. Recess is a percentage of the layer from that boundary to the next one. The last layer uses the last recorded sample, which may represent only part of the layer."],
    ["Set the percentage", "Enable starts unchecked for new settings. In simulation with Create profile off, unchecked or 0% stops at the selected boundary. Enable and change Recess to preview extra passes. Reset clears Enable and restores 35%. Save stores the target and settings. Start uses the current controls while the profile is open."],
    ["Read the preview", "#Ex_Passes counts complete scans, including a shorter final scan. Dose (nC/µm²) estimates only the additional milling dose. The beam current and spot spacing stay fixed. The arrow shows normal and final dwell in milliseconds. Effective recess reflects scanner timing resolution. It is an estimate, not a depth measurement."],
    ["Example", "For a layer spanning 10 normal passes, 35% requires 3.5 passes. With 0.010 ms normal dwell, the fourth scan uses 0.005 ms if supported. At 0.010 nC/µm² per pass the extra dose is 0.035 nC/µm²."],
    ["Missing values", "A dash means the preview is incomplete. Check the boundary, lens lookup, material, current, dwell, overlap and single drawn footprint. Simulation can estimate the pass count from recorded passes or replay frames. Set enough repeats to cover the target plus extra passes."],
    ["Hardware restrictions", "Production is preview only. Hardware Start is blocked with recess enabled. Disabling recess restores ordinary hardware milling without an automatic profile stop. Recorded frames cannot confirm a physical endpoint. A qualified controller must verify the live boundary, calibration, registration, dose limits and beam blanking. After interrupted or uncertain delivery, review the run before any further exposure."]
  ],
  "zh-CN": [
    ["选择层", "打开已保存的曲线并选择灰度边界。凹进百分比以此边界到下一边界的厚度为基准。最后一层使用最后一个样本，可能仅覆盖部分厚度。"],
    ["设置百分比", "默认不勾选。模拟时关闭创建曲线，未启用或设为 0% 时在选定边界停止。启用后调整百分比。重置会取消启用并恢复 35%。保存会记录目标和设置。曲线打开时启动使用当前值。"],
    ["查看预览", "#Ex_Passes 包括最后一次缩短驻留的扫描。剂量仅估算额外铣削量。束流和点间距保持不变。箭头表示正常和末遍驻留时间（毫秒）。有效百分比考虑了硬件时间分辨率，并非实测深度。"],
    ["示例", "一层需要 10 遍时，35% 等于 3.5 遍。若硬件支持，前三遍驻留 0.010 ms，第四遍 0.005 ms。每遍剂量为 0.010 nC/µm² 时，额外剂量为 0.035 nC/µm²。"],
    ["缺少数值", "横线表示预览不完整。请检查边界、透镜校准、材料、束流、驻留时间、重叠率及单个绘制区域。模拟可用记录遍数或回放帧估算。重复次数应覆盖目标和额外遍数。"],
    ["硬件限制", "生产模式仅预览。启用凹进时阻止硬件启动。取消启用后恢复普通铣削，不按曲线自动停止。硬件需要验证实时边界、校准、对准、剂量上限和束流消隐。中断或剂量不确定时，请先核查记录。"]
  ],
  "zh-TW": [
    ["選擇層", "開啟已儲存的曲線並選擇灰階邊界。凹進百分比以此邊界到下一邊界的厚度為基準。最後一層使用最後一個樣本，可能僅涵蓋部分厚度。"],
    ["設定百分比", "預設不勾選。模擬時關閉建立曲線，未啟用或設為 0% 時在選定邊界停止。啟用後調整百分比。重設會取消啟用並恢復 35%。儲存會記錄目標和設定。曲線開啟時啟動使用目前值。"],
    ["查看預覽", "#Ex_Passes 包括最後一次縮短停留的掃描。劑量僅估算額外銑削量。束流和點間距保持不變。箭頭表示正常和末遍停留時間（毫秒）。有效百分比考慮了硬體時間解析度，並非實測深度。"],
    ["範例", "一層需要 10 遍時，35% 等於 3.5 遍。若硬體支援，前三遍停留 0.010 ms，第四遍 0.005 ms。每遍劑量為 0.010 nC/µm² 時，額外劑量為 0.035 nC/µm²。"],
    ["缺少數值", "橫線表示預覽不完整。請檢查邊界、透鏡校準、材料、束流、停留時間、重疊率及單一繪製區域。模擬可用記錄遍數或回放影格估算。重複次數應涵蓋目標和額外遍數。"],
    ["硬體限制", "生產模式僅預覽。啟用凹進時阻止硬體啟動。取消啟用後恢復普通銑削，不按曲線自動停止。硬體需要驗證即時邊界、校準、對準、劑量上限和束流消隱。中斷或劑量不確定時，請先核查記錄。"]
  ]
};

const readbacks = {
  en: ["Instrument feedback reported by the service", "Beam blanking readback", "Measured charge", "Qualified live endpoint", "Hardware interlock", "Reported", "Unavailable", "Unknown"],
  "zh-CN": ["服务报告的仪器反馈", "束流消隐回读", "实测电荷", "已验证的实时终点", "硬件互锁", "已报告", "不可用", "未知"],
  "zh-TW": ["服務回報的儀器回饋", "束流消隱讀回", "實測電荷", "已驗證的即時終點", "硬體互鎖", "已回報", "無法使用", "未知"]
};

const blankingLabels = {
  en: ["Blanking commands", "Blank on release", "Stall watchdog", "Last selector event", "On", "Off",
    "Before takeover, the controller commands blanking. During scanning, individual pixels can change blanking. The FPGA can force blanking on release and during a stall. A release_acknowledged event confirms the FPGA processed the hand-back sequence. It does not measure beam current or confirm the physical blanker position."],
  "zh-CN": ["消隐命令", "释放时消隐", "停滞监控", "最近的选择器事件", "开", "关",
    "接管前控制器发出消隐命令。扫描时可逐点改变消隐状态。释放或停滞时 FPGA 可强制消隐。release_acknowledged 仅表明 FPGA 已处理交还命令，无法测量束流或确认实际消隐状态。"],
  "zh-TW": ["消隱命令", "釋放時消隱", "停滯監控", "最近的選擇器事件", "開", "關",
    "接管前控制器發出消隱命令。掃描時可逐點改變消隱狀態。釋放或停滯時 FPGA 可強制消隱。release_acknowledged 僅表示 FPGA 已處理交還命令，無法測量束流或確認實際消隱狀態。"]
};

export function RecessHelp() {
  const {locale, t} = useTranslation();
  const feedback = useAppSelector(s => s.status.defaults?.recess_feedback);
  const labels = readbacks[locale];
  const blank = blankingLabels[locale];
  const config = useAppSelector(s => s.status.defaults?.blanking_config);
  const event = useAppSelector(s => s.status.lastError ? null : s.status.service?.scan_selector?.event);
  const title = t("processing.customPatterns.recessHelp");
  return <HelpPopover title={title} ariaLabel={title}>
    {help[locale].map(([heading, body]) => <section key={heading}><h3>{heading}</h3><p>{body}</p></section>)}
    <section><h3>{blank[0]}</h3>
      <p>{blank[6]}</p>
      <div>{blank[1]} · {config?.blank_when_released === true ? blank[4] : config?.blank_when_released === false ? blank[5] : labels[7]}</div>
      <div>{blank[2]} · {config?.stall_blank_ms == null ? labels[7] : config.stall_blank_ms === 0 ? blank[5] : config.stall_blank_ms + " ms"}</div>
      <div>{blank[3]} · <code>{event || labels[7]}</code></div>
    </section>
    <section><h3>{labels[0]}</h3>
      <ul>{(["blank_readback","measured_charge","qualified_endpoint","hardware_interlock"] as const).map((key,i) =>
        <li key={key}>{labels[i+1]} · <strong>{labels[feedback?.[key] === true ? 5 : feedback?.[key] === false ? 6 : 7]}</strong></li>)}</ul>
    </section>
  </HelpPopover>;
}
