# Local fixture only. Never opens files or connects to a model.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = 'Ciel UIA sample'
$form.Width = 360
$form.Height = 340
$form.StartPosition = 'CenterScreen'

$note = New-Object Windows.Forms.TextBox
$note.AccessibleName = 'Sample note'
$note.Left = 12
$note.Top = 10
$note.Width = 160

$noteLabel = New-Object Windows.Forms.Label
$noteLabel.Text = 'Note:'
$noteLabel.Left = 182
$noteLabel.Top = 13
$noteLabel.Width = 150
$note.Add_TextChanged({ $noteLabel.Text = 'Note:' + $note.Text })

$secret = New-Object Windows.Forms.TextBox
$secret.AccessibleName = 'Blocked field'
$secret.UseSystemPasswordChar = $true
$secret.Left = 12
$secret.Top = 40
$secret.Width = 160

$customSecret = New-Object Windows.Forms.TextBox
$customSecret.AccessibleName = 'Blocked custom'
$customSecret.PasswordChar = '*'
$customSecret.Left = 12
$customSecret.Top = 70
$customSecret.Width = 160

$button = New-Object Windows.Forms.Button
$button.Text = 'Sample click'
$button.Left = 12
$button.Top = 102
$button.Width = 150
$button.Add_Click({ $button.Text = 'Clicked' })

$toggle = New-Object Windows.Forms.CheckBox
$toggle.Text = 'Sample toggle'
$toggle.Left = 12
$toggle.Top = 138
$toggle.Width = 150
$toggle.Add_CheckedChanged({
    $toggle.Text = if ($toggle.Checked) { 'Toggled on' } else { 'Sample toggle' }
})

$list = New-Object Windows.Forms.ListBox
$list.AccessibleName = 'Sample list'
$list.Left = 12
$list.Top = 170
$list.Width = 160
$list.Height = 64
1..20 | ForEach-Object { [void]$list.Items.Add("Item $_") }

$scrollLabel = New-Object Windows.Forms.Label
$scrollLabel.Text = 'Top:0'
$scrollLabel.Left = 182
$scrollLabel.Top = 174
$scrollLabel.Width = 150

$scrollTimer = New-Object Windows.Forms.Timer
$scrollTimer.Interval = 100
$scrollTimer.Add_Tick({
    $next = 'Top:' + $list.TopIndex
    if ($scrollLabel.Text -ne $next) { $scrollLabel.Text = $next }
})

$rename = New-Object Windows.Forms.Button
$rename.Text = 'Rename title'
$rename.Left = 12
$rename.Top = 246
$rename.Width = 150
$rename.Add_Click({ $form.Text = 'Ciel UIA sample (changed)' })

$form.Controls.AddRange(@($note, $noteLabel, $secret, $customSecret, $button, $toggle, $list, $scrollLabel, $rename))
$form.Add_Shown({
    [Console]::WriteLine($form.Handle.ToInt64())
    [Console]::Out.Flush()
})
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 60000
$timer.Add_Tick({ $form.Close() })
$scrollTimer.Start()
$timer.Start()
[Windows.Forms.Application]::Run($form)
$scrollTimer.Stop()
$scrollTimer.Dispose()
$timer.Stop()
$timer.Dispose()
$form.Dispose()
