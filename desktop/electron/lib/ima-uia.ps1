$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CcbImaWindow {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr handle, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr handle);
    [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr handle, int index);
    [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr handle, int index, IntPtr value);
    [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr handle, uint colorKey, byte alpha, uint flags);
    [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr handle, out uint colorKey, out byte alpha, out uint flags);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr handle, out RECT rect);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr handle, IntPtr insertAfter, int x, int y, int cx, int cy, uint flags);
}
'@

$script:Request = $null
$script:Root = [System.Windows.Automation.AutomationElement]::RootElement
$script:RawWalker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$script:ControlWalker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$script:Hidden = $false

function Wait-For {
    param([Parameter(Mandatory=$true)][scriptblock]$Probe, [int]$TimeoutMs = 12000)
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    do {
        $value = $null
        try { $value = & $Probe } catch {}
        if ($value) { return $value }
        Start-Sleep -Milliseconds 200
    } while ($watch.ElapsedMilliseconds -lt $TimeoutMs)
    return $null
}

function Test-Usable {
    param($Element)
    if ($null -eq $Element) { return $false }
    if ($script:Hidden) { return $true }
    try {
        $rect = $Element.Current.BoundingRectangle
        return -not $Element.Current.IsOffscreen -and $rect.Width -gt 0 -and $rect.Height -gt 0 `
            -and $rect.X -gt -10000 -and $rect.Y -gt -10000 `
            -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsInfinity($rect.Y)
    } catch { return $false }
}

function Get-MainWindow {
    $expectedPath = [System.IO.Path]::GetFullPath([string]$script:Request.exePath)
    $processes = @(Get-CimInstance Win32_Process -Filter "Name='ima.copilot.exe'" | Where-Object {
        if (-not $_.ExecutablePath) { return $false }
        if (-not [string]::Equals([System.IO.Path]::GetFullPath($_.ExecutablePath), $expectedPath, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
        $command = [string]$_.CommandLine
        return $command -notlike '*--user-data-dir=*' -and $command -notlike '*--remote-debugging-*'
    })
    $processIds = @($processes | ForEach-Object { [int]$_.ProcessId })
    if (-not $processIds.Count) { throw '未找到默认用户数据目录下的 ima 主进程，请正常启动 ima 后重试' }
    $windows = @()
    foreach ($child in $script:Root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)) {
        if ($processIds -contains [int]$child.Current.ProcessId -and $child.Current.Name -eq 'ima') { $windows += $child }
    }
    if (-not $windows.Count) { throw '未找到 ima 主窗口，请启动并完成登录后重试' }
    if ($windows.Count -gt 1) {
        $withSettings = @($windows | Where-Object { Get-SettingsDocument $_ })
        if ($withSettings.Count -eq 1) { return $withSettings[0] }
        throw '检测到多个 ima 主窗口，已停止以避免写入错误实例'
    }
    return $windows[0]
}

function Set-WindowForeground {
    param($Window)
    $handle = [IntPtr]$Window.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero) { throw 'ima 主窗口不支持前台激活' }
    if ([CcbImaWindow]::IsIconic($handle)) { [void][CcbImaWindow]::ShowWindowAsync($handle, 9) }
    [void][CcbImaWindow]::SetForegroundWindow($handle)
}

function Find-Name {
    param($Parent, [Parameter(Mandatory=$true)][string]$Name, $ControlType = $null, [switch]$IncludeOffscreen)
    if ($null -eq $Parent) { return @() }
    $nameCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $Name)
    $condition = $nameCondition
    if ($null -ne $ControlType) {
        $typeCondition = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, $ControlType)
        $condition = New-Object System.Windows.Automation.AndCondition($nameCondition, $typeCondition)
    }
    return @($Parent.FindAll([System.Windows.Automation.TreeScope]::Descendants, $condition) | Where-Object {
        $IncludeOffscreen -or (Test-Usable $_)
    })
}

function Find-Class {
    param($Parent, [Parameter(Mandatory=$true)][string]$Fragment, [switch]$IncludeOffscreen)
    if ($null -eq $Parent) { return @() }
    $results = @()
    $stack = New-Object System.Collections.Stack
    $child = $script:RawWalker.GetFirstChild($Parent)
    while ($child) {
        $stack.Push($child)
        $child = $script:RawWalker.GetNextSibling($child)
    }
    while ($stack.Count) {
        $current = $stack.Pop()
        if ($current.Current.ClassName -like ('*' + $Fragment + '*') -and ($IncludeOffscreen -or (Test-Usable $current))) {
            $results += $current
        }
        $child = $script:RawWalker.GetFirstChild($current)
        while ($child) {
            $stack.Push($child)
            $child = $script:RawWalker.GetNextSibling($child)
        }
    }
    return $results
}

function Get-SettingsDocument {
    param($Window)
    $documents = @(Find-Name $Window 'ima设置' ([System.Windows.Automation.ControlType]::Document) | Where-Object {
        -not $_.Current.IsOffscreen
    })
    if ($documents.Count -gt 1) { throw '检测到多个 ima 设置页面，已停止操作' }
    if ($documents.Count) { return $documents[0] }
    return $null
}

function Get-ElementText {
    param($Element)
    if ($null -eq $Element) { return '' }
    $queue = New-Object System.Collections.Queue
    $queue.Enqueue($Element)
    while ($queue.Count) {
        $current = $queue.Dequeue()
        if ($current.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text -and $current.Current.Name) {
            return [string]$current.Current.Name
        }
        $child = $script:RawWalker.GetFirstChild($current)
        while ($child) {
            $queue.Enqueue($child)
            $child = $script:RawWalker.GetNextSibling($child)
        }
    }
    return ''
}

function Get-AncestorByClass {
    param($Element, [Parameter(Mandatory=$true)][string]$Fragment, [int]$Levels = 8)
    $current = $Element
    for ($i = 0; $i -lt $Levels -and $null -ne $current; $i++) {
        if ($current.Current.ClassName -like ('*' + $Fragment + '*')) { return $current }
        $current = $script:RawWalker.GetParent($current)
    }
    return $null
}

function Get-Dialog {
    param($Window, [Parameter(Mandatory=$true)][string]$Title)
    $titles = @(Find-Name $Window $Title ([System.Windows.Automation.ControlType]::Text))
    $dialogs = @()
    foreach ($titleElement in $titles) {
        if ($titleElement.Current.IsOffscreen) { continue }
        $dialog = Get-AncestorByClass $titleElement 'dialogWrap'
        if (-not $dialog -and $Title -eq '确定删除') {
            $dialog = Get-AncestorByClass $titleElement '_deleteConfirmDialog_'
        }
        if ($dialog) { $dialogs += $dialog }
    }
    if ($dialogs.Count -gt 1) { throw '检测到多个 ima 模型弹窗，已停止操作' }
    if ($dialogs.Count) { return $dialogs[0] }
    return $null
}

function Get-AnyModelDialog {
    param($Window)
    foreach ($title in @('添加自定义模型', '编辑自定义模型', '确定删除')) {
        $dialog = Get-Dialog $Window $title
        if ($dialog) { return $dialog }
    }
    return $null
}

function Test-Invoke {
    param($Element)
    if ($null -eq $Element) { return $false }
    try {
        $pattern = $Element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
        return $null -ne $pattern
    } catch { return $false }
}

function Invoke-Element {
    param($Element)
    if (-not (Test-Invoke $Element)) { throw 'ima 官方控件不支持安全调用，已停止操作' }
    $pattern = $Element.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)
    $pattern.Invoke()
}

function Invoke-SelfOrParent {
    param($Element, [int]$Levels = 5, [switch]$MenuOption)
    $current = $Element
    for ($i = 0; $i -lt $Levels -and $null -ne $current; $i++) {
        if ((Test-Invoke $current) -and $current.Current.ClassName -notlike '*scrollableList*' `
                -and $current.Current.ControlType -ne [System.Windows.Automation.ControlType]::ListItem) {
            if (-not $MenuOption -or ($current.Current.BoundingRectangle.Height -gt 10 -and $current.Current.BoundingRectangle.Height -lt 110)) {
                Invoke-Element $current
                return
            }
        }
        $current = $script:RawWalker.GetParent($current)
    }
    throw '未找到 ima 官方可调用控件，已停止操作'
}

function Scroll-Element {
    param($Element)
    try {
        $pattern = $Element.GetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern)
        if ($pattern) { $pattern.ScrollIntoView() }
    } catch {}
}

function Get-ModelPageRoot {
    param($Document)
    if ($null -eq $Document) { return $null }
    $labels = @(Find-Name $Document '添加自定义模型' ([System.Windows.Automation.ControlType]::Text) -IncludeOffscreen)
    foreach ($label in $labels) {
        $root = Get-AncestorByClass $label '_addItem_'
        if ($root) { return $root }
    }
    return $null
}

function Get-Preferred {
    param($Document, [Parameter(Mandatory=$true)][string]$Label)
    $labels = @(Find-Name $Document $Label ([System.Windows.Automation.ControlType]::Text) -IncludeOffscreen)
    if ($labels.Count -ne 1) { throw ('无法唯一定位 ima 首选模型行：' + $Label) }
    $row = Get-AncestorByClass $labels[0] '_row_'
    if (-not $row) { throw ('当前 ima 版本的首选模型行不受支持：' + $Label) }
    $options = @(Find-Class $row '_option_' -IncludeOffscreen)
    if ($options.Count -ne 1) { throw ('无法唯一定位 ima 首选模型控件：' + $Label) }
    Scroll-Element $options[0]
    $names = @(Find-Class $options[0] '_optionName_' -IncludeOffscreen)
    $name = if ($names.Count) { Get-ElementText $names[0] } else { '' }
    return [pscustomobject]@{ Element = $options[0]; Name = $name }
}

function Ensure-ModelSettings {
    param($Window)
    if (Get-AnyModelDialog $Window) { throw 'ima 已有模型编辑或删除弹窗，请先手动关闭，避免覆盖未保存内容' }
    $document = Get-SettingsDocument $Window
    if (-not $document) {
        $buttons = @(Find-Name $Window '设置' ([System.Windows.Automation.ControlType]::Button) | Where-Object {
            $_.Current.ClassName -like '*HoverImageButton*'
        })
        if ($buttons.Count -ne 1) {
            if (@(Find-Name $Window '登录').Count) { throw 'ima 未登录，请先在 ima 中登录，再重新执行一键配置' }
            throw '未找到 ima 设置入口，请确认客户端已登录并显示主界面'
        }
        Invoke-Element $buttons[0]
        $document = Wait-For { Get-SettingsDocument $Window } 10000
        if (-not $document) { throw 'ima 设置页面打开超时，请先登录后重试' }
    }
    if (-not $script:Hidden) { $document.SetFocus() }
    $page = Get-ModelPageRoot $document
    if (-not $page) {
        $sessionState = $script:Request.windowState
        $restoreLayout = $script:Hidden -and $sessionState -and [bool]$sessionState.settingsOpen -and -not [bool]$sessionState.modelSettingsOpen
        if ($restoreLayout) {
            $handle = [IntPtr]([long]$sessionState.handle)
            [void][CcbImaWindow]::SetWindowPos($handle, [IntPtr]::Zero, [int]$sessionState.left, [int]$sessionState.top,
                [int]$sessionState.width, [int]$sessionState.height, 0x14)
        }
        try {
            $links = @(Find-Name $document '支持自定义模型' ([System.Windows.Automation.ControlType]::Hyperlink))
            if ($links.Count -gt 1) { throw '检测到多个 ima 模型设置入口，已停止操作' }
            if ($links.Count -eq 1) {
                Invoke-Element $links[0]
            } else {
                $entries = @(Find-Name $document '模型设置' ([System.Windows.Automation.ControlType]::Text))
                if ($entries.Count -ne 1) {
                    if (@(Find-Name $document '加载失败，请重试').Count) { throw 'ima 云端模型列表加载失败，请在客户端重试后再配置' }
                    throw '未找到 ima 模型设置入口，请先在设置中打开模型设置'
                }
                Invoke-SelfOrParent $entries[0]
            }
            $page = Wait-For { Get-ModelPageRoot (Get-SettingsDocument $Window) } 15000
            if (-not $page) {
                if (@(Find-Name $document '加载失败，请重试').Count) { throw 'ima 云端模型列表加载失败，请在客户端重试后再配置' }
                throw 'ima 模型设置页加载超时，请确认已登录且网络可用'
            }
        } finally {
            if ($restoreLayout) {
                $handle = [IntPtr]([long]$sessionState.handle)
                [void][CcbImaWindow]::SetWindowPos($handle, [IntPtr]::Zero, -32000, -32000, 0, 0, 0x15)
            }
        }
    }
    $ready = Wait-For {
        $doc = Get-SettingsDocument $Window
        $ask = Get-Preferred $doc '问问ima'
        $copilot = Get-Preferred $doc '我的copilot'
        if ($ask.Name -and $copilot.Name) { return $true }
        return $null
    } 12000
    if (-not $ready) {
        $document = Get-SettingsDocument $Window
        $ask = Get-Preferred $document '问问ima'
        $copilot = Get-Preferred $document '我的copilot'
        throw ('ima 首选模型尚未加载完成，请稍后重试（状态 ' + [int]([bool]$ask.Name) + '/' + [int]([bool]$copilot.Name) + '）')
    }
    return Get-SettingsDocument $Window
}

function Get-ModelItems {
    param($Document)
    $items = @()
    foreach ($item in @(Find-Class $Document '_modelItem_' -IncludeOffscreen)) {
        $names = @(Find-Class $item '_modelName_' -IncludeOffscreen)
        if ($names.Count -gt 1) { continue }
        $name = if ($names.Count -eq 1) { Get-ElementText $names[0] } else { Get-ElementText $item }
        if ($name) { $items += [pscustomobject]@{ Element = $item; Name = $name } }
    }
    return $items
}

function Find-ModelItem {
    param($Document, [Parameter(Mandatory=$true)][string]$ModelName)
    $matches = @(Get-ModelItems $Document | Where-Object { $_.Name -ceq $ModelName })
    if ($matches.Count -gt 1) { throw ('ima 中存在重复的同名模型：' + $ModelName) }
    if ($matches.Count) { return $matches[0] }
    return $null
}

function Open-AddDialog {
    param($Window, $Document)
    $page = Get-ModelPageRoot $Document
    if (-not $page) { throw '未找到 ima 添加自定义模型入口' }
    Scroll-Element $page
    Invoke-Element $page
    $dialog = Wait-For { Get-Dialog $Window '添加自定义模型' } 8000
    if (-not $dialog) { throw 'ima 添加自定义模型弹窗未打开' }
    return $dialog
}

function Select-CustomSupplier {
    param($Window, $Dialog)
    if (@(Find-Name $Dialog 'https://api.example.com/v1/chat/completions' ([System.Windows.Automation.ControlType]::Edit) -IncludeOffscreen).Count) { return }
    $triggers = @(Find-Name $Dialog '选择模型厂商' ([System.Windows.Automation.ControlType]::Text) -IncludeOffscreen)
    if ($triggers.Count -ne 1) { throw '当前 ima 版本的模型厂商控件不受支持' }
    Invoke-SelfOrParent $triggers[0]
    $custom = Wait-For {
        $items = @(Find-Name $Window '自定义' ([System.Windows.Automation.ControlType]::MenuItem))
        if ($items.Count -eq 1) { return $items[0] }
        return $null
    } 6000
    if (-not $custom) { throw 'ima 自定义厂商菜单未打开' }
    Invoke-Element $custom
    $ready = Wait-For {
        if (@(Find-Name $Dialog 'https://api.example.com/v1/chat/completions' ([System.Windows.Automation.ControlType]::Edit) -IncludeOffscreen).Count -eq 1) { return $true }
        return $null
    } 6000
    if (-not $ready) { throw 'ima 自定义模型表单未就绪' }
}

function Get-Edit {
    param($Dialog, [Parameter(Mandatory=$true)][string]$Name)
    $edits = @(Find-Name $Dialog $Name ([System.Windows.Automation.ControlType]::Edit) -IncludeOffscreen)
    if ($edits.Count -ne 1) { throw ('无法唯一定位 ima 输入框：' + $Name) }
    return $edits[0]
}

function Set-EditValue {
    param($Dialog, [Parameter(Mandatory=$true)][string]$Name, [AllowEmptyString()][string]$Value)
    $edit = Get-Edit $Dialog $Name
    Scroll-Element $edit
    try {
        $pattern = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    } catch { throw ('ima 输入框不支持安全写入：' + $Name) }
    if ($pattern.Current.IsReadOnly) { throw ('ima 输入框为只读：' + $Name) }
    $pattern.SetValue($Value)
}

function Get-EditValue {
    param($Dialog, [Parameter(Mandatory=$true)][string]$Name)
    if ($Name -eq '输入你的API Key') { throw '禁止读取 ima API Key 输入框' }
    $edit = Get-Edit $Dialog $Name
    $pattern = $edit.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    return [string]$pattern.Current.Value
}

function Close-Dialog {
    param($Window, $Dialog)
    if ($null -eq $Dialog) { return }
    for ($attempt = 0; $attempt -lt 3; $attempt++) {
        $closers = @(Find-Class $Dialog '_closeIcon_' -IncludeOffscreen | Where-Object { Test-Invoke $_ })
        if ($closers.Count -eq 1) { Invoke-Element $closers[0] }
        $closed = Wait-For { if ($null -eq (Get-AnyModelDialog $Window)) { return $true }; return $null } 10000
        if ($closed) { return }
        $Dialog = Get-AnyModelDialog $Window
        if ($null -eq $Dialog) { return }
    }
    throw 'ima 模型弹窗未能关闭，已停止以避免覆盖未保存内容'
}

function Get-ErrorToast {
    param($Window)
    $messages = @()
    foreach ($element in @(Find-Class $Window 't-message' -IncludeOffscreen)) {
        if ($element.Current.ClassName -notlike '*t-is-error*') { continue }
        $text = Get-ElementText $element
        if ($text) { $messages += $text }
    }
    return @($messages | Select-Object -Unique)
}

function Save-Dialog {
    param($Window, $Dialog, [Parameter(Mandatory=$true)][string]$Title)
    $labels = @(Find-Name $Dialog '保存' ([System.Windows.Automation.ControlType]::Text) -IncludeOffscreen)
    if ($labels.Count -ne 1) { throw '未找到 ima 保存按钮' }
    $button = Get-AncestorByClass $labels[0] '_saveBtn_'
    if (-not $button -or -not (Test-Invoke $button)) { throw '当前 ima 版本的保存按钮不受支持' }
    $ready = Wait-For {
        if ($button.Current.ClassName -notlike '*_disabled_*') { return $true }
        return $null
    } 6000
    if (-not $ready) { throw 'ima 模型表单未通过官方校验，请检查地址和模型名称' }
    Invoke-Element $button
    $saveResult = Wait-For {
        if ($null -eq (Get-Dialog $Window $Title)) { return $true }
        $errors = @(Get-ErrorToast $Window)
        if ($errors.Count) { return [string]$errors[0] }
        return $null
    } 90000
    if ($saveResult -is [string]) { throw ('ima 官方保存失败：' + $saveResult) }
    if ($saveResult -ne $true) { throw 'ima 官方保存未完成，请检查网络或账号状态；不会重复提交' }
}

function Find-ContextMenuOption {
    param($Window, [Parameter(Mandatory=$true)][string]$Name)
    $items = @(Find-Name $Window $Name ([System.Windows.Automation.ControlType]::MenuItem))
    if (-not $items.Count) {
        $items = @(Find-Name $Window $Name ([System.Windows.Automation.ControlType]::Text) | Where-Object {
            $parent = $script:RawWalker.GetParent($_)
            $parent -and $parent.Current.ClassName -like '*_item_*' -and (Test-Invoke $parent)
        })
    }
    if ($items.Count -gt 1) { throw ('检测到多个 ima 菜单项：' + $Name) }
    if ($items.Count) { return $items[0] }
    return $null
}

function Open-EditDialog {
    param($Window, $Document, [Parameter(Mandatory=$true)][string]$ModelName)
    $item = Find-ModelItem $Document $ModelName
    if (-not $item) { return $null }
    Scroll-Element $item.Element
    $more = @(Find-Class $item.Element '_moreBtn_' -IncludeOffscreen)
    if ($more.Count -ne 1) { throw ('无法定位 ima 模型操作菜单：' + $ModelName) }
    if ($more[0].Current.ClassName -notlike '*t-popup-open*') { Invoke-SelfOrParent $more[0] 3 }
    $edit = Wait-For { Find-ContextMenuOption $Window '编辑' } 6000
    if (-not $edit) { throw 'ima 模型编辑菜单未打开' }
    Invoke-SelfOrParent $edit 3
    $dialog = Wait-For { Get-Dialog $Window '编辑自定义模型' } 8000
    if (-not $dialog) { throw 'ima 编辑自定义模型弹窗未打开' }
    return $dialog
}

function Add-Model {
    param($Window)
    $document = Ensure-ModelSettings $Window
    if (Find-ModelItem $document ([string]$script:Request.modelName)) {
        return [pscustomobject]@{ ok = $true; status = 'exists' }
    }
    $dialog = Open-AddDialog $Window $document
    $saved = $false
    try {
        Select-CustomSupplier $Window $dialog
        Set-EditValue $dialog 'https://api.example.com/v1/chat/completions' ([string]$script:Request.apiUri)
        Set-EditValue $dialog '输入你的API Key' ([string]$script:Request.apiKey)
        Set-EditValue $dialog '输入模型名称' ([string]$script:Request.modelName)
        Save-Dialog $Window $dialog '添加自定义模型'
        $saved = $true
    } finally {
        if (-not $saved) { Close-Dialog $Window (Get-Dialog $Window '添加自定义模型') }
    }
    $found = Wait-For { Find-ModelItem (Get-SettingsDocument $Window) ([string]$script:Request.modelName) } 15000
    if (-not $found) { throw 'ima 官方保存后模型列表未出现新条目' }
    return [pscustomobject]@{ ok = $true; status = 'added' }
}

function Read-Model {
    param($Window)
    $document = Ensure-ModelSettings $Window
    $item = Find-ModelItem $document ([string]$script:Request.modelName)
    if (-not $item -and [int]$script:Request.waitMs -gt 0) {
        $item = Wait-For { Find-ModelItem (Get-SettingsDocument $Window) ([string]$script:Request.modelName) } ([int]$script:Request.waitMs)
    }
    if (-not $item) { return [pscustomobject]@{ ok = $true; exists = $false } }
    $dialog = Open-EditDialog $Window $document ([string]$script:Request.modelName)
    try {
        $apiUri = Get-EditValue $dialog 'https://api.example.com/v1/chat/completions'
        $modelName = Get-EditValue $dialog '输入模型名称'
    } finally {
        Close-Dialog $Window $dialog
    }
    return [pscustomobject]@{ ok = $true; exists = $true; modelName = $modelName; apiUri = $apiUri }
}

function Update-Model {
    param($Window)
    $document = Ensure-ModelSettings $Window
    $item = Find-ModelItem $document ([string]$script:Request.modelName)
    if (-not $item) {
        if ($script:Request.allowMissing) { return Add-Model $Window }
        return [pscustomobject]@{ ok = $true; status = 'missing' }
    }
    $dialog = Open-EditDialog $Window $document ([string]$script:Request.modelName)
    $saved = $false
    try {
        $currentUri = Get-EditValue $dialog 'https://api.example.com/v1/chat/completions'
        $expected = [string]$script:Request.expectedApiUri
        if ($expected -and $currentUri -cne $expected) { throw ('模型接口地址已被修改，已停止覆盖：' + [string]$script:Request.modelName) }
        Set-EditValue $dialog 'https://api.example.com/v1/chat/completions' ([string]$script:Request.apiUri)
        Set-EditValue $dialog '输入你的API Key' ([string]$script:Request.apiKey)
        Set-EditValue $dialog '输入模型名称' ([string]$script:Request.modelName)
        Save-Dialog $Window $dialog '编辑自定义模型'
        $saved = $true
    } finally {
        if (-not $saved) { Close-Dialog $Window (Get-Dialog $Window '编辑自定义模型') }
    }
    return [pscustomobject]@{ ok = $true; status = 'updated' }
}

function Delete-Model {
    param($Window)
    $document = Ensure-ModelSettings $Window
    $item = Find-ModelItem $document ([string]$script:Request.modelName)
    if (-not $item) { return [pscustomobject]@{ ok = $true; status = 'missing' } }
    $expected = [string]$script:Request.expectedApiUri
    if ($expected) {
        $current = Read-Model $Window
        if (-not $current.exists) { return [pscustomobject]@{ ok = $true; status = 'missing' } }
        if ($current.apiUri -cne $expected) { throw ('模型接口地址已被修改，已停止删除：' + [string]$script:Request.modelName) }
        $document = Ensure-ModelSettings $Window
        $item = Find-ModelItem $document ([string]$script:Request.modelName)
    }
    Scroll-Element $item.Element
    $more = @(Find-Class $item.Element '_moreBtn_' -IncludeOffscreen)
    if ($more.Count -ne 1) { throw ('无法定位 ima 模型操作菜单：' + [string]$script:Request.modelName) }
    if ($more[0].Current.ClassName -notlike '*t-popup-open*') { Invoke-SelfOrParent $more[0] 3 }
    $delete = Wait-For { Find-ContextMenuOption $Window '删除' } 6000
    if (-not $delete) { throw 'ima 模型删除菜单未打开' }
    Invoke-SelfOrParent $delete 3
    $dialog = Wait-For { Get-Dialog $Window '确定删除' } 6000
    if (-not $dialog) { throw 'ima 删除确认弹窗未打开' }
    $confirmed = $false
    try {
        $labels = @(Find-Name $dialog '删除' ([System.Windows.Automation.ControlType]::Text) -IncludeOffscreen)
        if (-not $labels.Count) {
            $labels = @(Find-Name $dialog '删除' ([System.Windows.Automation.ControlType]::Button) -IncludeOffscreen)
        }
        if ($labels.Count -ne 1) { throw '未找到 ima 删除确认按钮' }
        $button = Get-AncestorByClass $labels[0] '_deleteConfirmBtn_'
        if (-not $button) { throw '当前 ima 版本的删除确认按钮不受支持' }
        Invoke-Element $button
        $confirmed = $true
    } finally {
        if (-not $confirmed) { Close-Dialog $Window $dialog }
    }
    $removed = Wait-For { if ($null -eq (Find-ModelItem (Get-SettingsDocument $Window) ([string]$script:Request.modelName))) { return $true }; return $null } 15000
    if (-not $removed) { throw 'ima 官方删除后模型条目仍存在' }
    return [pscustomobject]@{ ok = $true; status = 'deleted' }
}

function Set-Preferred {
    param($Window)
    $document = Ensure-ModelSettings $Window
    $label = if ([string]$script:Request.scene -eq 'ask') { '问问ima' } elseif ([string]$script:Request.scene -eq 'copilot') { '我的copilot' } else { throw '未知 ima 首选模型场景' }
    $modelName = [string]$script:Request.modelName
    $preferred = Get-Preferred $document $label
    if ($preferred.Name -ceq $modelName) { return [pscustomobject]@{ ok = $true; status = 'unchanged' } }
    Invoke-Element $preferred.Element
    $popup = $null
    try {
        $popup = Wait-For {
            $lists = @(Find-Class $Window '_scrollableList_' | Where-Object { $_.Current.ClassName -like '*_modelList_*' })
            if ($lists.Count -eq 1) { return $lists[0] }
            return $null
        } 12000
        if (-not $popup) { throw 'ima 首选模型列表未打开或加载超时' }
        $labels = @(Find-Name $popup $modelName ([System.Windows.Automation.ControlType]::Text) -IncludeOffscreen)
        if ($labels.Count -ne 1) { throw ('首选模型列表中未唯一定位：' + $modelName) }
        $target = $labels[0]
        Scroll-Element $target
        Invoke-SelfOrParent $target 6 -MenuOption
        $selected = Wait-For {
            $current = Get-Preferred (Get-SettingsDocument $Window) $label
            if ($current.Name -ceq $modelName -and $current.Element.Current.ClassName -notlike '*t-popup-open*') { return $true }
            return $null
        } 12000
        if (-not $selected) { throw ('ima 首选模型保存后未生效：' + $label) }
    } catch {
        try {
            $current = Get-Preferred (Get-SettingsDocument $Window) $label
            if ($current.Element.Current.ClassName -like '*t-popup-open*') { Invoke-Element $current.Element }
        } catch {}
        throw
    }
    return [pscustomobject]@{ ok = $true; status = 'updated' }
}

function Get-MainWindowWithRetry {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $lastError = $null
    do {
        try { return Get-MainWindow } catch {
            $lastError = $_
            if ($_.Exception.Message -notmatch '未找到.*ima 主(?:进程|窗口)') { throw }
        }
        Start-Sleep -Milliseconds 300
    } while ($watch.ElapsedMilliseconds -lt 20000)
    if ($lastError) { throw $lastError }
    throw 'ima 主窗口等待超时'
}

function Set-WindowTransparency {
    param($Window, [IntPtr]$PreviousForeground)
    $handle = [IntPtr]$Window.Current.NativeWindowHandle
    if ($handle -eq [IntPtr]::Zero) { throw 'ima 主窗口不支持无感配置' }
    $wasIconic = [CcbImaWindow]::IsIconic($handle)
    Set-WindowForeground $Window
    $settingsDocument = Get-SettingsDocument $Window
    $settingsOpen = $null -ne $settingsDocument
    $modelSettingsOpen = $settingsOpen -and $null -ne (Get-ModelPageRoot $settingsDocument)
    $modelDialogOpen = $null -ne (Get-AnyModelDialog $Window)
    $originalRect = New-Object CcbImaWindow+RECT
    if (-not [CcbImaWindow]::GetWindowRect($handle, [ref]$originalRect)) { throw '无法读取 ima 窗口位置' }
    $originalStyle = [CcbImaWindow]::GetWindowLongPtr($handle, -20)
    $styleValue = $originalStyle.ToInt64()
    $wasLayered = ($styleValue -band 0x80000) -ne 0
    $colorKey = [uint32]0
    $alpha = [byte]255
    $layeredFlags = [uint32]0
    if ($wasLayered) { [void][CcbImaWindow]::GetLayeredWindowAttributes($handle, [ref]$colorKey, [ref]$alpha, [ref]$layeredFlags) }
    $moved = $false
    try {
        [void][CcbImaWindow]::SetWindowLongPtr($handle, -20, [IntPtr]($styleValue -bor 0x80020))
        if (-not [CcbImaWindow]::SetLayeredWindowAttributes($handle, 0, 0, 2)) { throw '无法隐藏 ima 设置窗口内容' }
        if (-not [CcbImaWindow]::SetWindowPos($handle, [IntPtr]::Zero, -32000, -32000, 0, 0, 0x15)) {
            throw '无法将 ima 设置窗口移出屏幕'
        }
        $moved = $true
    } catch {
        if ($moved) {
            [void][CcbImaWindow]::SetWindowPos($handle, [IntPtr]::Zero, $originalRect.Left, $originalRect.Top,
                ($originalRect.Right - $originalRect.Left), ($originalRect.Bottom - $originalRect.Top), 0x14)
        }
        if ($wasLayered) {
            [void][CcbImaWindow]::SetLayeredWindowAttributes($handle, $colorKey, $alpha, $layeredFlags)
        } else {
            [void][CcbImaWindow]::SetLayeredWindowAttributes($handle, 0, 255, 2)
        }
        [void][CcbImaWindow]::SetWindowLongPtr($handle, -20, $originalStyle)
        throw
    }
    $script:Hidden = $true
    if ($PreviousForeground -ne [IntPtr]::Zero -and $PreviousForeground -ne $handle) {
        [void][CcbImaWindow]::SetForegroundWindow($PreviousForeground)
    }
    return [pscustomobject]@{
        handle = [string]$handle.ToInt64()
        style = [string]$styleValue
        wasLayered = [bool]$wasLayered
        colorKey = [uint32]$colorKey
        alpha = [byte]$alpha
        layeredFlags = [uint32]$layeredFlags
        wasIconic = [bool]$wasIconic
        left = [int]$originalRect.Left
        top = [int]$originalRect.Top
        width = [int]($originalRect.Right - $originalRect.Left)
        height = [int]($originalRect.Bottom - $originalRect.Top)
        previousForeground = [string]$PreviousForeground.ToInt64()
        settingsOpen = [bool]$settingsOpen
        modelSettingsOpen = [bool]$modelSettingsOpen
        modelDialogOpen = [bool]$modelDialogOpen
    }
}

function Get-SettingsBackButton {
    param($Document)
    if ($null -eq $Document) { return $null }
    $documentRect = $Document.Current.BoundingRectangle
    $buttons = @(Find-Class $Document '_iconButton_' -IncludeOffscreen | Where-Object {
        $rect = $_.Current.BoundingRectangle
        -not $_.Current.IsOffscreen -and
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
        $rect.X -ge $documentRect.X -and $rect.X -lt ($documentRect.X + 60) -and
        $rect.Y -ge $documentRect.Y -and $rect.Y -lt ($documentRect.Y + 60) -and
        (Test-Invoke $_)
    })
    if ($buttons.Count -gt 1) { throw '检测到多个 ima 设置页返回按钮，窗口状态恢复已停止' }
    if ($buttons.Count) { return $buttons[0] }
    return $null
}

function Restore-SettingsPage {
    param($Window, $State)
    if ($null -eq $State) { return }
    if (-not [bool]$State.modelDialogOpen) {
        $dialog = Get-AnyModelDialog $Window
        if ($dialog) { Close-Dialog $Window $dialog }
    }
    $document = Get-SettingsDocument $Window
    if ([bool]$State.settingsOpen) {
        if ([bool]$State.modelSettingsOpen -or -not $document) { return }
        $back = Get-SettingsBackButton $document
        if (-not $back) { return }
        $handle = [IntPtr]([long]$State.handle)
        [void][CcbImaWindow]::SetWindowPos($handle, [IntPtr]::Zero, [int]$State.left, [int]$State.top,
            [int]$State.width, [int]$State.height, 0x14)
        Invoke-Element $back
        $returned = Wait-For {
            $current = Get-SettingsDocument $Window
            if ($current -and $null -eq (Get-SettingsBackButton $current)) { return $true }
            return $null
        } 10000
        if (-not $returned) { throw 'ima 模型设置页未能返回原设置页，已停止以避免覆盖用户页面' }
        return
    }
    if (-not $document) { return }
    $documentRect = $document.Current.BoundingRectangle
    $closers = @(Find-Class $document '_iconButton_' -IncludeOffscreen | Where-Object {
        $rect = $_.Current.BoundingRectangle
        -not $_.Current.IsOffscreen -and
        $_.Current.ControlType -eq [System.Windows.Automation.ControlType]::Button -and
        $rect.X -gt ($documentRect.X + $documentRect.Width - 60) -and
        $rect.Y -lt ($documentRect.Y + 60) -and
        (Test-Invoke $_)
    })
    if ($closers.Count -ne 1) { throw '无法唯一定位 ima 设置页关闭按钮，窗口状态恢复已停止' }
    Invoke-Element $closers[0]
    $closed = Wait-For { if ($null -eq (Get-SettingsDocument $Window)) { return $true }; return $null } 10000
    if (-not $closed) { throw 'ima 设置页未能关闭，已停止以避免覆盖用户页面' }
}

function Restore-WindowState {
    param($State)
    $handle = [IntPtr]([long]$State.handle)
    [void][CcbImaWindow]::SetWindowPos($handle, [IntPtr]::Zero, [int]$State.left, [int]$State.top,
        [int]$State.width, [int]$State.height, 0x14)
    if ($State.wasLayered) {
        [void][CcbImaWindow]::SetLayeredWindowAttributes($handle, [uint32]$State.colorKey, [byte]$State.alpha, [uint32]$State.layeredFlags)
    } else {
        [void][CcbImaWindow]::SetLayeredWindowAttributes($handle, 0, 255, 2)
    }
    [void][CcbImaWindow]::SetWindowLongPtr($handle, -20, [IntPtr]([long]$State.style))
    if ([bool]$State.wasIconic) { [void][CcbImaWindow]::ShowWindowAsync($handle, 6) }
    $currentForeground = [CcbImaWindow]::GetForegroundWindow()
    $previousForeground = [IntPtr]([long]$State.previousForeground)
    if ($currentForeground -eq $handle -and $previousForeground -ne [IntPtr]::Zero -and $previousForeground -ne $handle) {
        [void][CcbImaWindow]::SetForegroundWindow($previousForeground)
    }
    $script:Hidden = $false
}

function Restore-WindowFallback {
    param($Window)
    $handle = [IntPtr]$Window.Current.NativeWindowHandle
    $style = [CcbImaWindow]::GetWindowLongPtr($handle, -20).ToInt64()
    if (($style -band 0x80020) -eq 0x80020) {
        [void][CcbImaWindow]::SetLayeredWindowAttributes($handle, 0, 255, 2)
        [void][CcbImaWindow]::SetWindowLongPtr($handle, -20, [IntPtr]($style -band (-bnot 0x20)))
    }
    $script:Hidden = $false
}

function Invoke-Request {
    $operation = [string]$script:Request.operation
    $state = $script:Request.windowState
    $isBegin = $operation -eq 'beginSession'
    $isEnd = $operation -eq 'endSession'
    $window = if ($state -and $state.handle) {
        [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([long]$state.handle))
    } else {
        Get-MainWindowWithRetry
    }
    if ($null -eq $window) { throw 'ima 主窗口已关闭，无法继续配置' }
    $createdState = $null
    $beginCompleted = $false
    try {
        if ($state -and $state.handle) {
            $script:Hidden = $true
        } elseif ($isBegin) {
            $previousForeground = [CcbImaWindow]::GetForegroundWindow()
            $createdState = Set-WindowTransparency $window $previousForeground
        } else {
            Set-WindowForeground $window
        }
        if ($isBegin) {
            $beginCompleted = $true
            return [pscustomobject]@{ ok = $true; windowState = $createdState }
        }
        switch ($operation) {
            'inspect' {
                $document = Ensure-ModelSettings $window
                $names = @(Get-ModelItems $document | ForEach-Object { $_.Name })
                $ask = Get-Preferred $document '问问ima'
                $copilot = Get-Preferred $document '我的copilot'
                return [pscustomobject]@{
                    ok = $true; models = @($names)
                    preferred = [pscustomobject]@{ ask = [string]$ask.Name; copilot = [string]$copilot.Name }
                }
            }
            'inspectModel' { return Read-Model $window }
            'add' { return Add-Model $window }
            'update' { return Update-Model $window }
            'delete' { return Delete-Model $window }
            'setPreferred' { return Set-Preferred $window }
            'endSession' {
                Restore-SettingsPage $window $state
                return [pscustomobject]@{ ok = $true }
            }
            default { throw '未知 ima UIA 操作' }
        }
    } finally {
        if ($isEnd) {
            if ($state -and $state.handle) { Restore-WindowState $state } else { Restore-WindowFallback $window }
        } elseif ($createdState -and (-not [bool]$script:Request.session -or ($isBegin -and -not $beginCompleted))) {
            Restore-WindowState $createdState
        }
    }
}
try {
    $raw = [Console]::In.ReadToEnd()
    $script:Request = $raw | ConvertFrom-Json
    $result = Invoke-Request
    [Console]::Out.Write(($result | ConvertTo-Json -Depth 6 -Compress))
} catch {
    $message = [string]$_.Exception.Message
    if (-not $message) { $message = 'ima 官方界面操作失败' }
    $result = [pscustomobject]@{ ok = $false; error = $message; line = [int]$_.InvocationInfo.ScriptLineNumber }
    [Console]::Out.Write(($result | ConvertTo-Json -Depth 3 -Compress))
}
