#define MyAppName "SkykingBot for X-Plane 12"
#define MyAppVersion "2.0.9"
#define MyAppExeName "SkykingBot.exe"

[Setup]
AppId={{A66E917B-A5BB-409D-876E-BEB67E2ED0C2}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
DefaultDirName={localappdata}\Programs\SkykingBot
DefaultGroupName={#MyAppName}
UninstallDisplayIcon={app}\{#MyAppExeName}
OutputDir=..\dist\installer
OutputBaseFilename=SkykingBot-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesInstallIn64BitMode=x64compatible

[Files]
Source: "..\dist\{#MyAppExeName}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\config.example.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\public\*"; DestDir: "{app}\public"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\xplane\SkykingBot.lua"; DestDir: "{code:GetFlyWithLuaScriptsDir}"; DestName: "SkykingBot.lua"; Flags: ignoreversion
Source: "..\streamlabs\SkykingBot\*"; DestDir: "{app}\streamlabs\SkykingBot"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\streamlabs\SkykingBot\*"; DestDir: "{code:GetStreamlabsChatbotScriptsDir}\SkykingBot"; Check: StreamlabsChatbotScriptsFolderSelected; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Open Bot Dashboard"; Filename: "{app}\{#MyAppExeName}"; Parameters: "--open-dashboard"
Name: "{group}\Uninstall {#MyAppName}"; Filename: "{uninstallexe}"

[Run]
Filename: "{app}\{#MyAppExeName}"; Parameters: "--open-dashboard"; Description: "Start the bot and open its dashboard"; Flags: postinstall nowait skipifsilent
Filename: "https://www.twitch.tv/login"; Description: "Open Twitch sign-in to log into the bot account"; Flags: postinstall shellexec skipifsilent

[Messages]
FinishedLabel=Thank you for using SkykingBot! Setup has finished installing [name] on your computer.

[Code]
var
  FlyWithLuaPage: TInputDirWizardPage;
  StreamlabsScriptsPage: TInputDirWizardPage;

procedure InitializeWizard;
begin
  FlyWithLuaPage := CreateInputDirPage(wpSelectDir,
	'Select the FlyWithLua Scripts folder',
	'X-Plane 12 only; not compatible with Microsoft Flight Simulator 2020 or 2024.',
	'Select the Scripts folder inside your X-Plane FlyWithLua plugin. The Lua bot file will be installed there.',
	False, 'Scripts');
  FlyWithLuaPage.Add('');
  FlyWithLuaPage.Values[0] := 'C:\X-Plane 12\Resources\plugins\FlyWithLua\Scripts';
  StreamlabsScriptsPage := CreateInputDirPage(FlyWithLuaPage.ID,
	'Optional: Install the Streamlabs Chatbot bridge',
	'Connect Streamlabs Chatbot events to SkykingBot.',
	'Select Streamlabs Chatbot''s Scripts folder to install the bridge automatically. Leave blank to skip; the files will remain in the SkykingBot installation folder.',
	False, 'Scripts');
  StreamlabsScriptsPage.Add('');
  StreamlabsScriptsPage.Values[0] := '';
end;

function GetFlyWithLuaScriptsDir(Param: String): String;
begin
  Result := FlyWithLuaPage.Values[0];
end;

function GetStreamlabsChatbotScriptsDir(Param: String): String;
begin
  Result := StreamlabsScriptsPage.Values[0];
end;

function StreamlabsChatbotScriptsFolderSelected: Boolean;
begin
  Result := Trim(StreamlabsScriptsPage.Values[0]) <> '';
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = FlyWithLuaPage.ID then
  begin
	if Trim(FlyWithLuaPage.Values[0]) = '' then
	begin
	  MsgBox('Choose the FlyWithLua Scripts folder in your X-Plane installation.', mbError, MB_OK);
	  Result := False;
	end;
  end;
end;
