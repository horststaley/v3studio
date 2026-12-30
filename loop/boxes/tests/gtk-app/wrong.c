// Leaks a block, or with an argument reads past it: the sanitizers have to say so, or their silence
// about the app means nothing.
#include <stdlib.h>
#include <string.h>

int
main (int argc, char **argv)
{
  (void)argv;
  char *volatile block = malloc (16);
  memset (block, 1, 16);
  if (argc > 1)
    return block[14 + argc];
  block = NULL;
  return 0;
}
