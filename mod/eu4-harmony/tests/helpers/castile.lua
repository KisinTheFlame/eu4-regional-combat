-- Castile's army 42 in province 1 of four in a row, all Castile's, selected;
-- Granada hostile. A test adds what it is about.
return function()
  return {
    player = "CAS",
    hostile = { { "CAS", "GRA" } },
    provinces = {
      { id = 1, name = "Toledo", owner = "CAS", neighbors = { 2 } },
      { id = 2, name = "Cuenca", owner = "CAS", neighbors = { 3 } },
      { id = 3, name = "Murcia", owner = "CAS", neighbors = { 4 } },
      { id = 4, name = "Valencia", owner = "CAS" },
      { id = 1300, kind = "sea", neighbors = { 4 } },
    },
    armies = { { id = 42, owner = "CAS", province = 1, regiments = 10 } },
    selected = 42,
  }
end
