-- Leaves a one-word command for widgets/native.ps1. !WriteKeyValue can't write
-- outside the Rainmeter folders, and this needs no extra process.
function Send(word)
  local f = io.open(SKIN:GetVariable('DataDir') .. '\\music.cmd', 'w')
  if f then f:write(word) f:close() end
end
