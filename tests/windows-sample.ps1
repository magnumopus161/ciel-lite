# Local fixture only. Never opens files or connects to a model.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$form = New-Object Windows.Forms.Form
$form.Text = 'Ciel UIA sample'
$note = New-Object Windows.Forms.TextBox
$note.AccessibleName = 'Sample note'
$note.Top = 10
$secret = New-Object Windows.Forms.TextBox
$secret.AccessibleName = 'Blocked field'
$secret.UseSystemPasswordChar = $true
$secret.Top = 50
$button = New-Object Windows.Forms.Button
$button.Text = 'Sample click'
$button.Width = 150
$button.Top = 90
$button.Add_Click({ $button.Text = 'Clicked' })
$form.Controls.AddRange(@($note, $secret, $button))
$form.Add_Shown({
    [Console]::WriteLine($form.Handle.ToInt64())
    [Console]::Out.Flush()
})
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 60000
$timer.Add_Tick({ $form.Close() })
$timer.Start()
[Windows.Forms.Application]::Run($form)
$timer.Dispose()
$form.Dispose()
