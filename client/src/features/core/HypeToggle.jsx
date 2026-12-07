import React from "react";
import { useHype } from "./HypeContext";
import { motion } from "framer-motion";

export const HypeToggle = () => {
  const { isHypeMode, toggleHypeMode } = useHype();

  return (
    <button
      onClick={toggleHypeMode}
      className={`relative flex items-center gap-2 rounded-xl border px-4 py-2 transition-colors duration-300 overflow-hidden ${
        isHypeMode
          ? "border-brand-400 bg-brand-500 text-white"
          : "border-[#29415b] bg-[#10243b] text-gray-300 hover:bg-[#142b45]"
      }`}
    >
      <motion.div
        animate={{ 
          rotate: isHypeMode ? [0, 10, -10, 0] : 0,
          scale: isHypeMode ? [1, 1.2, 1] : 1
        }}
        transition={{ repeat: isHypeMode ? Infinity : 0, duration: 2 }}
      >
        {isHypeMode ? "🔥" : "✨"}
      </motion.div>
      <span className="text-xs font-bold uppercase tracking-widest">
        {isHypeMode ? "Hype Mode ON" : "Normal Mode"}
      </span>
      
    </button>
  );
};
